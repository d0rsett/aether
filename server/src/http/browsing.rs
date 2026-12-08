use super::{
    handlers::{body, decode, principal, scalar},
    *,
};
use aether_protocol::{Cursor, FileId, MAX_JSON_BYTES};
use axum::{extract::Path, Extension};
use serde::{Deserialize, Serialize};

fn bounded_json(value: impl Serialize) -> Result<Response> {
    let bytes = serde_json::to_vec(&value).map_err(|_| Error::Task)?;
    if bytes.len() > MAX_JSON_BYTES {
        return Err(Error::Protocol(ProtocolError::QuotaExceeded {}));
    }
    Ok(([(header::CONTENT_TYPE, "application/json")], bytes).into_response())
}

pub(super) async fn knowledge(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(vault): Path<String>,
    request: Request,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let query: crate::writes::KnowledgeQuery = decode(&body(request, 48 * 1024).await?)?;
        bounded_json(
            state
                .work(move |store| store.knowledge(&principal.actor, &vault, query))
                .await?,
        )
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

pub(super) async fn portable_settings(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(vault): Path<String>,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        bounded_json(
            state
                .work(move |store| store.portable_settings(&principal.actor, &vault))
                .await?,
        )
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

pub(super) async fn note(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path((vault, file)): Path<(String, String)>,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let file = scalar(file)?;
        bounded_json(
            state
                .work(move |store| store.browser_note(&principal.actor, &vault, &file))
                .await?,
        )
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Page {
    after: Option<FileId>,
    through: Option<Cursor>,
}
pub(super) async fn tree(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(vault): Path<String>,
    request: Request,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let page: Page = decode(&body(request, 4096).await?)?;
        bounded_json(
            state
                .work(move |store| {
                    store.file_page(
                        &principal.actor,
                        &vault,
                        page.after.as_ref(),
                        page.through.as_ref(),
                    )
                })
                .await?,
        )
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Render {
    file_id: FileId,
    content: String,
    anchor: Option<String>,
}
pub(super) async fn render(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(vault): Path<String>,
    request: Request,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let input: Render = decode(&body(request, MAX_JSON_BYTES).await?)?;
        bounded_json(
            state
                .work(move |store| {
                    store.render_note(
                        &principal.actor,
                        &vault,
                        &input.file_id,
                        &input.content,
                        input.anchor.as_deref(),
                    )
                })
                .await?,
        )
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Link {
    file_id: FileId,
    target: String,
    #[serde(default = "default_wiki")]
    wiki: bool,
}
fn default_wiki() -> bool {
    true
}
pub(super) async fn resolve(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(vault): Path<String>,
    request: Request,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let input: Link = decode(&body(request, 8192).await?)?;
        bounded_json(
            state
                .work(move |store| {
                    store.resolve_note_link(
                        &principal.actor,
                        &vault,
                        &input.file_id,
                        &input.target,
                        input.wiki,
                    )
                })
                .await?,
        )
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}

pub(super) async fn anchor(
    State(state): State<ApiState>,
    Extension(context): Extension<Context>,
    Path(vault): Path<String>,
    request: Request,
) -> Response {
    let result = async {
        let principal = principal(&context)?;
        let vault = scalar(vault)?;
        let input: Render = decode(&body(request, MAX_JSON_BYTES).await?)?;
        let anchor = input
            .anchor
            .ok_or(Error::Protocol(ProtocolError::InvalidRequest {}))?;
        bounded_json(
            state
                .work(move |store| {
                    store.locate_note_anchor(
                        &principal.actor,
                        &vault,
                        &input.file_id,
                        &input.content,
                        &anchor,
                    )
                })
                .await?,
        )
    }
    .await;
    result.unwrap_or_else(|error| failure(&context.id, error))
}
