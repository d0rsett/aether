use axum::body::{Body, Bytes, HttpBody};
use http_body::{Frame, SizeHint};
use std::{
    future::Future,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::sync::OwnedSemaphorePermit;

/// Keep admission charged while response bytes are retained by the transport,
/// including its last chunk after the body itself has reached EOF.
struct Chunk {
    bytes: Bytes,
    _permit: Option<Arc<OwnedSemaphorePermit>>,
}
impl AsRef<[u8]> for Chunk {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}
pub(super) struct ResponseBody {
    inner: Body,
    permit: Option<Arc<OwnedSemaphorePermit>>,
    remainder: Option<Bytes>,
    deadline: Pin<Box<tokio::time::Sleep>>,
    finished: bool,
}
impl ResponseBody {
    pub fn new(inner: Body, permit: Option<OwnedSemaphorePermit>, timeout: Duration) -> Self {
        Self {
            inner,
            permit: permit.map(Arc::new),
            remainder: None,
            deadline: Box::pin(tokio::time::sleep(timeout)),
            finished: false,
        }
    }
    fn chunk(&mut self, mut bytes: Bytes) -> Bytes {
        let chunk = bytes.split_to(bytes.len().min(64 * 1024));
        if !bytes.is_empty() {
            self.remainder = Some(bytes);
        }
        Bytes::from_owner(Chunk {
            bytes: chunk,
            _permit: self.permit.clone(),
        })
    }
}
impl HttpBody for ResponseBody {
    type Data = Bytes;
    type Error = axum::Error;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<std::result::Result<Frame<Bytes>, axum::Error>>> {
        if self.finished {
            return Poll::Ready(None);
        }
        if self.deadline.as_mut().poll(cx).is_ready() {
            self.finished = true;
            self.remainder = None;
            self.permit = None;
            return Poll::Ready(Some(Err(axum::Error::new(std::io::Error::from(
                std::io::ErrorKind::TimedOut,
            )))));
        }
        if let Some(bytes) = self.remainder.take() {
            return Poll::Ready(Some(Ok(Frame::data(self.chunk(bytes)))));
        }
        match Pin::new(&mut self.inner).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => match frame.into_data() {
                Ok(bytes) => Poll::Ready(Some(Ok(Frame::data(self.chunk(bytes))))),
                Err(frame) => Poll::Ready(Some(Ok(frame))),
            },
            Poll::Ready(None) => {
                self.finished = true;
                self.permit = None;
                Poll::Ready(None)
            }
            Poll::Ready(Some(Err(error))) => {
                self.finished = true;
                self.permit = None;
                Poll::Ready(Some(Err(error)))
            }
            Poll::Pending => Poll::Pending,
        }
    }
    fn is_end_stream(&self) -> bool {
        self.finished
    }
    fn size_hint(&self) -> SizeHint {
        let extra = self.remainder.as_ref().map_or(0, |b| b.len() as u64);
        let inner = self.inner.size_hint();
        let mut hint = SizeHint::new();
        hint.set_lower(inner.lower().saturating_add(extra));
        if let Some(upper) = inner.upper() {
            hint.set_upper(upper.saturating_add(extra));
        }
        hint
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn pending_transport_chunks_keep_admission_reserved_after_body_drop() {
        let semaphore = Arc::new(tokio::sync::Semaphore::new(1));
        let permit = semaphore.clone().acquire_owned().await.expect("permit");
        let mut body = ResponseBody::new(
            Body::from(vec![1u8; 128 * 1024]),
            Some(permit),
            Duration::from_secs(5),
        );
        let frame = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx))
            .await
            .expect("frame")
            .expect("body");
        let chunk = frame.into_data().expect("data");
        assert_eq!(chunk.len(), 64 * 1024);
        drop(body);
        assert_eq!(semaphore.available_permits(), 0);
        drop(chunk);
        assert_eq!(semaphore.available_permits(), 1);
    }
    #[tokio::test]
    async fn expired_responses_release_buffered_data_and_admission() {
        let semaphore = Arc::new(tokio::sync::Semaphore::new(1));
        let permit = semaphore.clone().acquire_owned().await.expect("permit");
        let mut body = ResponseBody::new(
            Body::from(vec![1u8; 128 * 1024]),
            Some(permit),
            Duration::ZERO,
        );
        tokio::time::sleep(Duration::from_millis(1)).await;
        let frame = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx))
            .await
            .expect("error frame");
        assert!(frame.is_err());
        assert!(body.is_end_stream());
        assert_eq!(semaphore.available_permits(), 1);
    }
}
