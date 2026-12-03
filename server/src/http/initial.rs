use super::{
    handlers::{body, decode, principal, scalar},
    *,
};
use axum::{extract::Path, Extension};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewVault {
    id: aether_protocol::VaultId,
    name: String,
}
fn transfer_permit(state: &ApiState) -> Result<tokio::sync::OwnedSemaphorePermit> {
    state.transfers.clone().try_acquire_owned().map_err(|_| {
        Error::Protocol(ProtocolError::TemporarilyUnavailable {
            retry_after_ms: Some(1000),
        })
    })
}
pub(super) async fn create_vault(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    request: Request,
) -> Response {
    let result = async {
        let actor = principal(&context)?;
        let input: NewVault = decode(&body(request, 4096).await?)?;
        Ok(Json(
            state
                .work(move |store| store.create_initial_vault(&actor.actor, &input.id, &input.name))
                .await?,
        )
        .into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn blob(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path((vault, upload)): Path<(String, String)>,
    request: Request,
) -> Response {
    let result = async {
        let actor = principal(&context)?;
        let vault = scalar(vault)?;
        let upload = scalar(upload)?;
        if one(request.headers(), "content-type").map_err(Error::Protocol)?
            != Some("application/octet-stream")
        {
            return Err(Error::Protocol(ProtocolError::InvalidRequest {}));
        }
        let hash = scalar(
            one(request.headers(), "x-content-sha256")
                .map_err(Error::Protocol)?
                .ok_or(Error::Protocol(ProtocolError::InvalidRequest {}))?
                .to_owned(),
        )?;
        let permit = transfer_permit(&state)?;
        let bytes = axum::body::to_bytes(
            request.into_body(),
            aether_protocol::MAX_FILE_BYTES as usize,
        )
        .await
        .map_err(|_| {
            Error::Protocol(ProtocolError::LimitExceeded {
                limit: aether_protocol::LimitKind::FileBytes,
            })
        })?;
        state
            .work(move |store| {
                let _permit = permit;
                store.initial_blob(&actor.actor, &vault, &upload, &hash, &bytes)
            })
            .await?;
        Ok(StatusCode::NO_CONTENT.into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn snapshot(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(vault): Path<String>,
    request: Request,
) -> Response {
    let result = async {
        let actor = principal(&context)?;
        let vault = scalar(vault)?;
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Create {
            id: aether_protocol::SnapshotId,
        }
        let input: Create = decode(&body(request, 1024).await?)?;
        let permit = transfer_permit(&state)?;
        Ok(Json(
            state
                .work(move |store| {
                    let _permit = permit;
                    store.snapshot(&actor.actor, &vault, &input.id)
                })
                .await?,
        )
        .into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn page(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path((snapshot, offset)): Path<(String, u32)>,
) -> Response {
    let result = async {
        let actor = principal(&context)?;
        let id = scalar(snapshot)?;
        Ok(Json(
            state
                .work(move |store| store.snapshot_page(&actor.actor, &id, offset))
                .await?,
        )
        .into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn content(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path((snapshot, file)): Path<(String, String)>,
) -> Response {
    let result = async {
        let actor = principal(&context)?;
        let id = scalar(snapshot)?;
        let file = scalar(file)?;
        let permit = transfer_permit(&state)?;
        let response = bytes_response(
            state
                .work(move |store| store.snapshot_content(&actor.actor, &id, &file))
                .await?,
        );
        let (parts, body) = response.into_parts();
        Ok(Response::from_parts(
            parts,
            Body::new(response::ResponseBody::new(
                body,
                Some(permit),
                REQUEST_TIMEOUT,
            )),
        ))
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
pub(super) async fn release(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(snapshot): Path<String>,
) -> Response {
    let result = async {
        let actor = principal(&context)?;
        let id = scalar(snapshot)?;
        state
            .work(move |store| store.release_snapshot(&actor.actor, &id))
            .await?;
        Ok(StatusCode::NO_CONTENT.into_response())
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
