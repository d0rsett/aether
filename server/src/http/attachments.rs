//! Passive media delivery, with bounded ranges and reauthorization between chunks.
use super::{
    handlers::{body, decode, principal, scalar},
    *,
};
use aether_protocol::VaultId;
use axum::{
    body::{Bytes, HttpBody},
    extract::Path,
    Extension,
};
use http_body::{Frame, SizeHint};
use std::{
    future::Future,
    pin::Pin,
    task::{Context as TaskContext, Poll},
};

pub(super) async fn plan(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(vault): Path<String>,
    request: Request,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let input: crate::writes::AttachmentImport = decode(&body(request, 16384).await?)?;
        Ok(Json(
            state
                .work(move |store| store.plan_attachment(&principal.actor, &vault, &input))
                .await?,
        )
        .into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

pub(super) async fn resolve(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(vault): Path<String>,
    request: Request,
) -> Response {
    let result = async {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Input {
            file_id: aether_protocol::FileId,
            target: String,
            wiki: bool,
        }
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let input: Input = decode(&body(request, 16384).await?)?;
        Ok(Json(
            state
                .work(move |store| {
                    store.resolve_attachment(
                        &principal.actor,
                        &vault,
                        &input.file_id,
                        &input.target,
                        input.wiki,
                    )
                })
                .await?,
        )
        .into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

/// A single range only. Unknown units, multiple ranges and overflow are rejected.
fn byte_range(value: &str, length: usize) -> Option<(usize, usize)> {
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    let number = |value: &str| {
        if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        value.parse::<usize>().ok()
    };
    if length == 0 {
        return None;
    }
    if start.is_empty() {
        let count = number(end)?;
        return (count > 0).then_some((length.saturating_sub(count), length - 1));
    }
    let start = number(start)?;
    let end = if end.is_empty() {
        length - 1
    } else {
        number(end)?.min(length - 1)
    };
    (start <= end && start < length).then_some((start, end))
}

pub(super) async fn media(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path((vault, file)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault: VaultId = scalar(vault)?;
        let file = scalar(file)?;
        let range = one(&headers, "range")
            .map_err(Error::Protocol)?
            .map(str::to_owned);
        let if_range = one(&headers, "if-range")
            .map_err(Error::Protocol)?
            .is_some();
        let permit = state.transfers.clone().try_acquire_owned().map_err(|_| {
            Error::Protocol(ProtocolError::TemporarilyUnavailable {
                retry_after_ms: Some(1000),
            })
        })?;
        let actor = principal.clone();
        let id = vault.clone();
        let stored = state
            .work(move |store| store.read_file(&actor.actor, &id, &file))
            .await?;
        let path = match &stored.state {
            aether_protocol::FileState::Live { path, .. } => path.as_str(),
            _ => return Err(Error::Protocol(ProtocolError::NotFound {})),
        };
        let mime = aether_core::attachments::passive_mime(path, &stored.bytes)
            .map_err(|_| Error::Protocol(ProtocolError::InvalidRequest {}))?;
        let length = stored.bytes.len();
        // No cache validators are issued. If-Range therefore never matches.
        let selected = if if_range { None } else { range.as_deref() };
        let (status, content_range, bytes) = if let Some(range) = selected {
            let Some((start, end)) = byte_range(range, length) else {
                return Ok((
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [(header::CONTENT_RANGE, format!("bytes */{length}"))],
                )
                    .into_response());
            };
            (
                StatusCode::PARTIAL_CONTENT,
                Some(format!("bytes {start}-{end}/{length}")),
                Bytes::from(stored.bytes).slice(start..=end),
            )
        } else {
            (StatusCode::OK, None, Bytes::from(stored.bytes))
        };
        let size = bytes.len();
        let body = response::ResponseBody::new(Body::from(bytes), Some(permit), REQUEST_TIMEOUT);
        let mut reply = Response::new(Body::new(AuthorizedBody {
            body,
            state,
            principal,
            vault,
            checking: None,
            finished: false,
        }));
        *reply.status_mut() = status;
        let headers = reply.headers_mut();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
        headers.insert(
            header::CONTENT_LENGTH,
            HeaderValue::from_str(&size.to_string()).map_err(|_| Error::Task)?,
        );
        headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        // Direct navigation must never execute PDF actions or grant SVG origin privileges.
        headers.insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_static("attachment"),
        );
        headers.insert(
            "content-security-policy",
            HeaderValue::from_static("sandbox; default-src 'none'; frame-ancestors 'none'"),
        );
        headers.insert(
            "cross-origin-resource-policy",
            HeaderValue::from_static("same-origin"),
        );
        if let Some(range) = content_range {
            headers.insert(
                header::CONTENT_RANGE,
                HeaderValue::from_str(&range).map_err(|_| Error::Task)?,
            );
        }
        Ok(reply)
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

type Authorization = Pin<Box<dyn Future<Output = Result<()>> + Send>>;
struct AuthorizedBody {
    body: response::ResponseBody,
    state: ApiState,
    principal: Arc<Principal>,
    vault: VaultId,
    checking: Option<Authorization>,
    finished: bool,
}
impl HttpBody for AuthorizedBody {
    type Data = Bytes;
    type Error = axum::Error;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<std::result::Result<Frame<Bytes>, axum::Error>>> {
        if self.finished {
            return Poll::Ready(None);
        }
        if self.checking.is_none() {
            let state = self.state.clone();
            let principal = self.principal.clone();
            let vault = self.vault.clone();
            self.checking = Some(Box::pin(async move {
                state
                    .work(move |store| {
                        if let Some(cookie) = &principal.session {
                            store.session_actor(cookie, None, false)?;
                        }
                        store.authorize_stream(&principal.actor, &vault)
                    })
                    .await
            }));
        }
        if let Some(check) = self.checking.as_mut() {
            match check.as_mut().poll(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(_)) => {
                    self.finished = true;
                    self.checking = None;
                    return Poll::Ready(Some(Err(axum::Error::new(std::io::Error::from(
                        std::io::ErrorKind::PermissionDenied,
                    )))));
                }
                Poll::Ready(Ok(())) => {}
            }
        }
        match Pin::new(&mut self.body).poll_frame(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(frame) => {
                self.checking = None;
                if frame.is_none() || frame.as_ref().is_some_and(|r| r.is_err()) {
                    self.finished = true;
                }
                Poll::Ready(frame)
            }
        }
    }
    fn is_end_stream(&self) -> bool {
        self.finished
    }
    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn revoked_actor_cannot_read_the_next_buffered_chunk(
    ) -> std::result::Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let store = Arc::new(Store::open(temp.path())?);
        store.initialize_owner("fixture", "synthetic-owner-password")?;
        let login = store.login("fixture", "synthetic-owner-password")?;
        let (actor, _) = store.session_actor(&login.token, None, false)?;
        let vault: VaultId = scalar("vlt_00000000000000000000000000000001".into())?;
        store.create_initial_vault(&actor, &vault, "Fixture")?;
        let api = Api::new(
            store.clone(),
            ApiOrigin::parse("https://aether.example.test")?,
        )?;
        let principal = Arc::new(Principal {
            actor: actor.clone(),
            session: Some(login.token),
            csrf: None,
            expires: None,
        });
        let mut body = AuthorizedBody {
            body: response::ResponseBody::new(
                Body::from(vec![1u8; 128 * 1024]),
                None,
                REQUEST_TIMEOUT,
            ),
            state: api.state.clone(),
            principal,
            vault,
            checking: None,
            finished: false,
        };
        let first = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx))
            .await
            .expect("first")
            .expect("authorized");
        assert_eq!(first.into_data().expect("data").len(), 64 * 1024);
        store.revoke_device(&actor, &scalar(actor.device.clone())?)?;
        let next = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx))
            .await
            .expect("denied");
        assert!(next.is_err());
        assert!(body.is_end_stream());
        Ok(())
    }
    #[test]
    fn ranges_cover_suffix_open_end_clamping_and_reject_ambiguous_values() {
        for (value, expected) in [
            ("bytes=0-2", Some((0, 2))),
            ("bytes=2-", Some((2, 9))),
            ("bytes=-3", Some((7, 9))),
            ("bytes=2-100", Some((2, 9))),
            ("bytes=-100", Some((0, 9))),
            ("bytes=10-", None),
            ("bytes=-0", None),
            ("bytes=5-2", None),
            ("bytes=+1-2", None),
            ("bytes=0-1,4-5", None),
            ("bytes=0-184467440737095516160", None),
            ("items=0-1", None),
        ] {
            assert_eq!(byte_range(value, 10), expected, "{value}");
        }
        assert_eq!(byte_range("bytes=0-", 0), None);
    }
}
