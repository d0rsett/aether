//! Bounded HTTP boundary. Filesystem rules and durable writes stay in core/store.
mod attachments;
pub(crate) mod audit;
mod browsing;
mod handlers;
mod initial;
mod response;
#[cfg(test)]
mod tests;
use crate::{auth, config::ApiOrigin, storage::Store, writes::Actor, Error, Result};
use aether_protocol::ProtocolError;
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;
use zeroize::Zeroizing;

const SESSION_COOKIE: &str = "__Host-aether_session";
const CSRF_COOKIE: &str = "__Host-aether_csrf";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
#[derive(Clone)]
pub(crate) struct ApiState {
    store: Arc<Store>,
    origin: ApiOrigin,
    admission: Arc<Semaphore>,
    blocking: Arc<Semaphore>,
    logins: Arc<Semaphore>,
    transfers: Arc<Semaphore>,
    window: Arc<Mutex<HashMap<String, (Instant, u32)>>>,
    stopping: Arc<AtomicBool>,
    audit: audit::Audit,
    jobs: Arc<Mutex<Vec<Instant>>>,
}
pub struct Api {
    pub router: Router,
    state: ApiState,
}
impl Api {
    pub(crate) fn diagnostics(&self) -> audit::Audit {
        self.state.audit.clone()
    }
    pub fn new(store: Arc<Store>, origin: ApiOrigin) -> Result<Self> {
        build(store, origin)
    }
    pub fn stop(&self) {
        self.state.stopping.store(true, Ordering::Release);
    }
    pub async fn drain(&self) -> Result<()> {
        let _all = self
            .state
            .blocking
            .clone()
            .acquire_many_owned(8)
            .await
            .map_err(|_| Error::Task)?;
        Ok(())
    }
}
pub(crate) struct Principal {
    actor: Actor,
    session: Option<Zeroizing<String>>,
    csrf: Option<Zeroizing<String>>,
    expires: Option<i64>,
}
#[derive(Clone)]
pub(crate) struct Context {
    id: String,
    principal: Option<Arc<Principal>>,
}

impl ApiState {
    fn workload(&self) -> Result<(usize, u64)> {
        let jobs = self.jobs.lock().map_err(|_| Error::Task)?;
        let age = jobs
            .iter()
            .map(|started| started.elapsed().as_millis())
            .max()
            .unwrap_or(0);
        Ok((jobs.len(), u64::try_from(age).unwrap_or(u64::MAX)))
    }
    async fn work<T: Send + 'static>(
        &self,
        task: impl FnOnce(Arc<Store>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        if self.stopping.load(Ordering::Acquire) {
            return Err(Error::Protocol(ProtocolError::TemporarilyUnavailable {
                retry_after_ms: None,
            }));
        }
        let permit = self.blocking.clone().try_acquire_owned().map_err(|_| {
            Error::Protocol(ProtocolError::TemporarilyUnavailable {
                retry_after_ms: Some(1000),
            })
        })?;
        let store = self.store.clone();
        let stopping = self.stopping.clone();
        let started = Instant::now();
        self.jobs.lock().map_err(|_| Error::Task)?.push(started);
        let job = StorageJob {
            jobs: self.jobs.clone(),
            started,
        };
        // A timed-out request does not cancel admitted filesystem writes. Keep
        // the blocking permit in the worker until the real use case completes.
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _job = job;
            if stopping.load(Ordering::Acquire) {
                return Err(Error::Protocol(ProtocolError::TemporarilyUnavailable {
                    retry_after_ms: None,
                }));
            }
            task(store)
        })
        .await
        .map_err(|_| Error::Task)?
    }
    fn admit_rate(&self, actor: &Actor) -> Result<()> {
        let mut windows = self.window.lock().map_err(|_| Error::Task)?;
        windows.retain(|_, (start, _)| start.elapsed() < Duration::from_secs(60));
        if windows.len() >= 256 && !windows.contains_key(&actor.device) {
            return Err(Error::Protocol(ProtocolError::RateLimited {
                retry_after_ms: 1000,
            }));
        }
        let window = windows
            .entry(actor.device.clone())
            .or_insert((Instant::now(), 0));
        if window.1 >= 120 {
            return Err(Error::Protocol(ProtocolError::RateLimited {
                retry_after_ms: 1000,
            }));
        }
        window.1 += 1;
        Ok(())
    }
}

/// A timed-out HTTP waiter must not remove work that still owns a worker slot.
struct StorageJob {
    jobs: Arc<Mutex<Vec<Instant>>>,
    started: Instant,
}
impl Drop for StorageJob {
    fn drop(&mut self) {
        if let Ok(mut jobs) = self.jobs.lock() {
            if let Some(position) = jobs.iter().position(|started| *started == self.started) {
                jobs.swap_remove(position);
            }
        }
    }
}

fn build(store: Arc<Store>, origin: ApiOrigin) -> Result<Api> {
    let state = ApiState {
        store,
        origin,
        admission: Arc::new(Semaphore::new(32)),
        blocking: Arc::new(Semaphore::new(8)),
        logins: Arc::new(Semaphore::new(2)),
        transfers: Arc::new(Semaphore::new(2)),
        window: Arc::new(Mutex::new(HashMap::new())),
        stopping: Arc::new(AtomicBool::new(false)),
        audit: audit::Audit::new()?,
        jobs: Arc::new(Mutex::new(Vec::new())),
    };
    let router = Router::new()
        .route("/api/operations-status", get(handlers::operations_status))
        .route("/api/auth/login", post(handlers::login))
        .route("/api/auth/session", get(handlers::identity))
        .route("/api/auth/logout", post(handlers::logout))
        .route(
            "/api/devices",
            get(handlers::devices).post(handlers::issue_device),
        )
        .route("/api/devices/{device}", delete(handlers::revoke_device))
        .route("/api/operations", post(handlers::operation))
        .route("/api/journal", post(handlers::journal))
        .route(
            "/api/vaults",
            get(handlers::vaults).post(initial::create_vault),
        )
        .route(
            "/api/initial/{vault}/blobs/{upload}",
            axum::routing::put(initial::blob),
        )
        .route("/api/initial/{vault}/snapshots", post(initial::snapshot))
        .route("/api/snapshots/{snapshot}", delete(initial::release))
        .route(
            "/api/snapshots/{snapshot}/pages/{offset}",
            get(initial::page),
        )
        .route(
            "/api/snapshots/{snapshot}/files/{file}",
            get(initial::content),
        )
        .route("/api/vaults/{vault}/tree", post(browsing::tree))
        .route("/api/vaults/{vault}/render", post(browsing::render))
        .route("/api/vaults/{vault}/resolve", post(browsing::resolve))
        .route("/api/vaults/{vault}/anchor", post(browsing::anchor))
        .route("/api/vaults/{vault}/knowledge", post(browsing::knowledge))
        .route(
            "/api/vaults/{vault}/settings",
            get(browsing::portable_settings),
        )
        .route("/api/vaults/{vault}/attachment", post(attachments::resolve))
        .route(
            "/api/vaults/{vault}/attachment-plan",
            post(attachments::plan),
        )
        .route("/api/vaults/{vault}/files/{file}/note", get(browsing::note))
        .route("/api/vaults/{vault}/files/{file}", get(handlers::file))
        .route(
            "/api/vaults/{vault}/files/{file}/media",
            get(attachments::media),
        )
        .route(
            "/api/uploads/{vault}/{upload}",
            axum::routing::put(initial::blob),
        )
        .route(
            "/api/vaults/{vault}/files/{file}/content",
            get(handlers::content),
        )
        .route(
            "/api/vaults/{vault}/files/{file}/revisions/{revision}/content",
            get(handlers::history),
        )
        .fallback(handlers::missing)
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state.clone());
    Ok(Api { router, state })
}

fn one<'a>(
    headers: &'a HeaderMap,
    name: &str,
) -> std::result::Result<Option<&'a str>, ProtocolError> {
    let mut values = headers.get_all(name).iter();
    let first = values.next();
    if values.next().is_some() {
        return Err(ProtocolError::InvalidRequest {});
    }
    first
        .map(|v| v.to_str().map_err(|_| ProtocolError::InvalidRequest {}))
        .transpose()
}
fn session_cookie(
    headers: &HeaderMap,
) -> std::result::Result<Option<Zeroizing<String>>, ProtocolError> {
    let Some(cookies) = one(headers, "cookie")? else {
        return Ok(None);
    };
    if cookies.len() > 4096 {
        return Err(ProtocolError::InvalidRequest {});
    }
    let mut session = None;
    for pair in cookies.split(';') {
        let Some((name, value)) = pair.trim().split_once('=') else {
            return Err(ProtocolError::InvalidRequest {});
        };
        if name == SESSION_COOKIE {
            if session.is_some() || !crate::access::valid_token(value) {
                return Err(ProtocolError::Unauthenticated {});
            }
            session = Some(Zeroizing::new(value.to_owned()));
        }
    }
    Ok(session)
}

async fn guard(State(state): State<ApiState>, mut request: Request, next: Next) -> Response {
    let id = auth::random_id("req").unwrap_or_else(|_| "req_unavailable".into());
    let admission = state.admission.clone().try_acquire_owned();
    let (mut response, permit) = if let Ok(permit) = admission {
        let process = async {
            let checked = (|| {
                let headers = request.headers();
                if headers
                    .iter()
                    .map(|(n, v)| n.as_str().len() + v.as_bytes().len())
                    .sum::<usize>()
                    > 16384
                {
                    return Err(ProtocolError::InvalidRequest {});
                }
                if !one(headers, "host")?
                    .is_some_and(|host| host.eq_ignore_ascii_case(&state.origin.authority))
                {
                    return Err(ProtocolError::Forbidden {});
                }
                if one(headers, "origin")?.is_some_and(|origin| origin != state.origin.as_str())
                    || one(headers, "sec-fetch-site")?
                        .is_some_and(|site| !matches!(site, "same-origin" | "none"))
                {
                    return Err(ProtocolError::Forbidden {});
                }
                if request.uri().query().is_some()
                    || one(headers, "content-encoding")?
                        .is_some_and(|encoding| encoding != "identity")
                {
                    return Err(ProtocolError::InvalidRequest {});
                }
                Ok(())
            })();
            if let Err(error) = checked {
                return protocol_failure(&id, error);
            }
            let login = request.uri().path() == "/api/auth/login";
            let principal = if login {
                if one(request.headers(), "origin").ok().flatten() != Some(state.origin.as_str()) {
                    return protocol_failure(&id, ProtocolError::Forbidden {});
                }
                None
            } else {
                let credentials = (|| {
                    let bearer = one(request.headers(), "authorization")?
                        .map(|s| {
                            s.strip_prefix("Bearer ")
                                .filter(|s| crate::access::valid_token(s))
                                .ok_or(ProtocolError::Unauthenticated {})
                        })
                        .transpose()?;
                    let cookie = session_cookie(request.headers())?;
                    if bearer.is_some() && cookie.is_some() {
                        return Err(ProtocolError::InvalidRequest {});
                    }
                    let csrf = one(request.headers(), "x-csrf-token")?
                        .map(|s| Zeroizing::new(s.to_owned()));
                    Ok((bearer.map(|s| Zeroizing::new(s.to_owned())), cookie, csrf))
                })();
                let (bearer, session, csrf) = match credentials {
                    Ok(credentials) => credentials,
                    Err(error) => return protocol_failure(&id, error),
                };
                let mutating = !matches!(*request.method(), Method::GET | Method::HEAD);
                if let Some(token) = bearer {
                    match state.work(move |store| store.device_actor(&token)).await {
                        Ok(actor) => Some(Arc::new(Principal {
                            actor,
                            session: None,
                            csrf: None,
                            expires: None,
                        })),
                        Err(Error::Protocol(error)) => return protocol_failure(&id, error),
                        Err(error) => return failure(&id, error),
                    }
                } else if let Some(session) = session {
                    if mutating
                        && one(request.headers(), "origin").ok().flatten()
                            != Some(state.origin.as_str())
                    {
                        return protocol_failure(&id, ProtocolError::Forbidden {});
                    }
                    let cookie = session.clone();
                    let provided = csrf.clone();
                    match state
                        .work(move |store| {
                            store.session_actor(
                                &cookie,
                                provided.as_deref().map(String::as_str),
                                mutating,
                            )
                        })
                        .await
                    {
                        Ok((actor, identity)) => Some(Arc::new(Principal {
                            actor,
                            session: Some(session),
                            csrf,
                            expires: Some(identity.expires_at),
                        })),
                        Err(Error::Protocol(error)) => return protocol_failure(&id, error),
                        Err(error) => return failure(&id, error),
                    }
                } else {
                    return protocol_failure(&id, ProtocolError::Unauthenticated {});
                }
            };
            if let Some(principal) = &principal {
                if let Err(error) = state.admit_rate(&principal.actor) {
                    return failure(&id, error);
                }
            }
            request.extensions_mut().insert(Context {
                id: id.clone(),
                principal,
            });
            next.run(request).await
        };
        let response = match tokio::time::timeout(REQUEST_TIMEOUT, process).await {
            Ok(response) => response,
            Err(_) => protocol_failure(
                &id,
                ProtocolError::TemporarilyUnavailable {
                    retry_after_ms: Some(1000),
                },
            ),
        };
        (response, Some(permit))
    } else {
        (
            protocol_failure(
                &id,
                ProtocolError::TemporarilyUnavailable {
                    retry_after_ms: Some(1000),
                },
            ),
            None,
        )
    };
    if let Ok(value) = HeaderValue::from_str(&id) {
        response.headers_mut().insert("x-request-id", value);
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response
        .headers_mut()
        .insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    // Only server-generated IDs and status categories reach logs. Never include
    // supplied URLs, bodies, cookies, credentials, paths, or raw storage errors.
    state.audit.record(id, response.status().as_u16());
    let (parts, body) = response.into_parts();
    Response::from_parts(
        parts,
        Body::new(response::ResponseBody::new(body, permit, REQUEST_TIMEOUT)),
    )
}

fn failure(id: &str, error: Error) -> Response {
    match error {
        Error::SnapshotExpired => (
            StatusCode::GONE,
            Json(json!({"requestId":id,"error":{"code":"snapshot_expired"}})),
        )
            .into_response(),
        Error::CatalogChanged => (
            StatusCode::CONFLICT,
            Json(json!({"requestId":id,"error":{"code":"catalog_changed"}})),
        )
            .into_response(),
        Error::Protocol(ProtocolError::Forbidden {}) => {
            protocol_failure(id, ProtocolError::NotFound {})
        }
        Error::Protocol(error) => protocol_failure(id, error),
        _ => protocol_failure(
            id,
            ProtocolError::TemporarilyUnavailable {
                retry_after_ms: None,
            },
        ),
    }
}
fn protocol_failure(id: &str, error: ProtocolError) -> Response {
    let status = match &error {
        ProtocolError::Unauthenticated {} => StatusCode::UNAUTHORIZED,
        ProtocolError::NotFound {} => StatusCode::NOT_FOUND,
        ProtocolError::Forbidden {} => StatusCode::FORBIDDEN,
        ProtocolError::Conflict { .. }
        | ProtocolError::EpochMismatch { .. }
        | ProtocolError::OperationIdReused {}
        | ProtocolError::OperationResultExpired {} => StatusCode::CONFLICT,
        ProtocolError::LimitExceeded { .. } => StatusCode::PAYLOAD_TOO_LARGE,
        ProtocolError::RateLimited { .. } | ProtocolError::QuotaExceeded {} => {
            StatusCode::TOO_MANY_REQUESTS
        }
        ProtocolError::TemporarilyUnavailable { .. } => StatusCode::SERVICE_UNAVAILABLE,
        ProtocolError::UnsupportedProtocol { .. } => StatusCode::UPGRADE_REQUIRED,
        _ => StatusCode::BAD_REQUEST,
    };
    let retry = match &error {
        ProtocolError::RateLimited { retry_after_ms }
        | ProtocolError::TemporarilyUnavailable {
            retry_after_ms: Some(retry_after_ms),
        } => Some(retry_after_ms.div_ceil(1000)),
        _ => None,
    };
    let mut response = (status, Json(json!({"requestId":id,"error":error}))).into_response();
    if let Some(seconds) = retry {
        if let Ok(value) = HeaderValue::from_str(&seconds.to_string()) {
            response.headers_mut().insert(header::RETRY_AFTER, value);
        }
    }
    response
}

fn bytes_response(bytes: Vec<u8>) -> Response {
    let mut response = Response::new(Body::from(bytes));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    response
}
