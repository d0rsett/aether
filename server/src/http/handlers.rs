use super::*;
use aether_protocol::{Envelope, Message, MAX_JSON_BYTES, PROTOCOL_VERSION};
use axum::{body::to_bytes, extract::Path, Extension};
use serde::Deserialize;

pub(super) async fn operations_status(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        if principal.session.is_none() {
            return Err(Error::Protocol(ProtocolError::Forbidden {}));
        }
        let (admitted_storage_jobs, oldest_storage_job_age_ms) = state.workload()?;
        let status = state
            .work(move |store| store.operations_status(&principal.actor))
            .await?;
        Ok(Json(json!({
            "storage": status,
            "admittedStorageJobs": admitted_storage_jobs,
            "oldestStorageJobAgeMs": oldest_storage_job_age_ms
        }))
        .into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

pub(super) fn principal(context: &Context) -> Result<Arc<Principal>> {
    context
        .principal
        .clone()
        .ok_or(Error::Protocol(ProtocolError::Unauthenticated {}))
}
pub(super) async fn body(request: Request, limit: usize) -> Result<Zeroizing<Vec<u8>>> {
    if one(request.headers(), "content-type")
        .map_err(Error::Protocol)?
        .map(|s| s.split(';').next().unwrap_or_default().trim())
        != Some("application/json")
    {
        return Err(Error::Protocol(ProtocolError::InvalidRequest {}));
    }
    to_bytes(request.into_body(), limit)
        .await
        .map(|b| Zeroizing::new(b.to_vec()))
        .map_err(|_| {
            Error::Protocol(ProtocolError::LimitExceeded {
                limit: aether_protocol::LimitKind::RequestBytes,
            })
        })
}
pub(super) fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    serde_json::from_slice(bytes).map_err(|_| Error::Protocol(ProtocolError::InvalidRequest {}))
}
pub(super) fn scalar<T: TryFrom<String>>(input: String) -> Result<T> {
    T::try_from(input).map_err(|_| Error::Protocol(ProtocolError::InvalidRequest {}))
}
fn wire(message: Message) -> Result<Response> {
    let json = aether_protocol::encode_json(&Envelope {
        protocol_version: PROTOCOL_VERSION,
        message,
    })
    .map_err(|_| Error::Schema)?;
    Ok(([(header::CONTENT_TYPE, "application/json")], json).into_response())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Login {
    username: String,
    password: String,
}

pub(super) async fn login(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    request: Request,
) -> Response {
    let result = async {
        let payload: Login = decode(&body(request, 8192).await?)?;
        let password = Zeroizing::new(payload.password);
        let permit = state.logins.clone().try_acquire_owned().map_err(|_| {
            Error::Protocol(ProtocolError::RateLimited {
                retry_after_ms: 1000,
            })
        })?;
        let grant = state
            .work(move |store| {
                let _permit = permit;
                store.login(&payload.username, &password)
            })
            .await?;
        let mut response =
            Json(json!({"identity":grant.identity,"csrfToken":&*grant.csrf})).into_response();
        for (name, value, http_only) in [
            (SESSION_COOKIE, &*grant.token, "; HttpOnly"),
            (CSRF_COOKIE, &*grant.csrf, ""),
        ] {
            let cookie = format!(
                "{name}={value}; Path=/; Secure; SameSite=Strict; Max-Age={}{}",
                crate::access::SESSION_LIFETIME_SECONDS,
                http_only
            );
            response.headers_mut().append(
                header::SET_COOKIE,
                HeaderValue::from_str(&cookie).map_err(|_| Error::Task)?,
            );
        }
        Ok(response)
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

pub(super) async fn identity(Extension(context): Extension<Context>) -> Response {
    match principal(&context) {
        Ok(principal)=>Json(json!({"ownerId":principal.actor.owner,"deviceId":principal.actor.device,"expiresAt":principal.expires})).into_response(),
        Err(error)=>failure(&context.id,error),
    }
}

pub(super) async fn vaults(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vaults = state
            .work(move |store| store.vaults(&principal.actor))
            .await?;
        Ok(Json(json!({"vaults":vaults})).into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn logout(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let session = principal
            .session
            .clone()
            .ok_or(Error::Protocol(ProtocolError::InvalidRequest {}))?;
        let csrf = principal
            .csrf
            .clone()
            .ok_or(Error::Protocol(ProtocolError::Forbidden {}))?;
        state
            .work(move |store| store.logout(&session, &csrf))
            .await?;
        let mut response = StatusCode::NO_CONTENT.into_response();
        for (name, http_only) in [(SESSION_COOKIE, "; HttpOnly"), (CSRF_COOKIE, "")] {
            let cookie = format!("{name}=; Path=/; Secure; SameSite=Strict; Max-Age=0{http_only}");
            response.headers_mut().append(
                header::SET_COOKIE,
                HeaderValue::from_str(&cookie).map_err(|_| Error::Task)?,
            );
        }
        Ok(response)
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

pub(super) async fn devices(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let devices = state
            .work(move |store| store.devices(&principal.actor))
            .await?;
        Ok(Json(json!({"devices":devices})).into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Device {
    label: String,
}
pub(super) async fn issue_device(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    request: Request,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let input: Device = decode(&body(request, 4096).await?)?;
        let grant = state
            .work(move |store| store.issue_device(&principal.actor, &input.label))
            .await?;
        Ok((
            StatusCode::CREATED,
            Json(json!({"device":grant.device,"token":&*grant.token})),
        )
            .into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn revoke_device(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(device): Path<String>,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let device = scalar(device)?;
        state
            .work(move |store| store.revoke_device(&principal.actor, &device))
            .await?;
        Ok(StatusCode::NO_CONTENT.into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

pub(super) async fn operation(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    request: Request,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let bytes = body(request, MAX_JSON_BYTES).await?;
        let json = std::str::from_utf8(&bytes)
            .map_err(|_| Error::Protocol(ProtocolError::InvalidRequest {}))?
            .to_owned();
        let result = state
            .work(move |store| store.apply_json(&principal.actor, &json))
            .await?;
        wire(Message::OperationResult(result))
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn journal(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    request: Request,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let bytes = body(request, 8192).await?;
        let json = std::str::from_utf8(&bytes)
            .map_err(|_| Error::Protocol(ProtocolError::InvalidRequest {}))?;
        let envelope = aether_protocol::decode_json(json).map_err(crate::writes::decode_error)?;
        let Message::JournalRequest(request) = envelope.message else {
            return Err(Error::Protocol(ProtocolError::InvalidRequest {}));
        };
        let page = state
            .work(move |store| store.journal(&principal.actor, &request))
            .await?;
        wire(Message::JournalPage(page))
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

pub(super) async fn file(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path((vault, file)): Path<(String, String)>,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let file = scalar(file)?;
        let file = state
            .work(move |store| store.read_file(&principal.actor, &vault, &file))
            .await?;
        Ok(Json(file.state).into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn content(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path((vault, file)): Path<(String, String)>,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let file = scalar(file)?;
        let file = state
            .work(move |store| store.read_file(&principal.actor, &vault, &file))
            .await?;
        Ok(bytes_response(file.bytes))
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn history(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path((vault, file, revision)): Path<(String, String, String)>,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let file = scalar(file)?;
        let revision = scalar(revision)?;
        let bytes = state
            .work(move |store| store.read_revision(&principal.actor, &vault, &file, &revision))
            .await?;
        Ok(bytes_response(bytes))
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn missing(Extension(context): Extension<Context>) -> Response {
    protocol_failure(&context.id, ProtocolError::NotFound {})
}
