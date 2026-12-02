//! Connection-level bounds cover backpressure where Hyper stops polling bodies.
use std::{
    future::Future,
    io,
    net::SocketAddr,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::{TcpListener, TcpStream},
    sync::{watch, OwnedSemaphorePermit, Semaphore},
    time::Sleep,
};

pub(crate) const CONNECTION_LIFETIME: Duration = Duration::from_secs(30);
pub(crate) struct Listener {
    listener: TcpListener,
    stop: watch::Receiver<bool>,
    connections: Arc<Semaphore>,
    lifetime: Duration,
}
impl Listener {
    pub fn new(listener: TcpListener, stop: watch::Receiver<bool>) -> Self {
        Self {
            listener,
            stop,
            connections: Arc::new(Semaphore::new(128)),
            lifetime: CONNECTION_LIFETIME,
        }
    }
    #[cfg(test)]
    pub fn with_lifetime(mut self, lifetime: Duration) -> Self {
        self.lifetime = lifetime;
        self
    }
}
impl axum::serve::Listener for Listener {
    type Io = Connection;
    type Addr = SocketAddr;
    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            match self.listener.accept().await {
                Ok((stream, address)) => {
                    if let Ok(permit) = self.connections.clone().try_acquire_owned() {
                        let mut stopped = self.stop.clone();
                        let cancelled = Box::pin(async move {
                            if !*stopped.borrow_and_update() {
                                let _ = stopped.changed().await;
                            }
                        });
                        return (
                            Connection {
                                stream,
                                deadline: Box::pin(tokio::time::sleep(self.lifetime)),
                                cancelled,
                                cancelled_done: false,
                                _permit: permit,
                            },
                            address,
                        );
                    }
                    drop(stream);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    }
    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.listener.local_addr()
    }
}
pub(crate) struct Connection {
    stream: TcpStream,
    deadline: Pin<Box<Sleep>>,
    cancelled: Pin<Box<dyn Future<Output = ()> + Send>>,
    cancelled_done: bool,
    _permit: OwnedSemaphorePermit,
}
impl Connection {
    fn check(&mut self, cx: &mut Context<'_>) -> io::Result<()> {
        if self.cancelled_done {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        if self.cancelled.as_mut().poll(cx).is_ready() {
            self.cancelled_done = true;
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        if self.deadline.as_mut().poll(cx).is_ready() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok(())
    }
}

impl AsyncRead for Connection {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if let Err(error) = self.check(cx) {
            return Poll::Ready(Err(error));
        }
        Pin::new(&mut self.stream).poll_read(cx, buffer)
    }
}
impl AsyncWrite for Connection {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        if let Err(error) = self.check(cx) {
            return Poll::Ready(Err(error));
        }
        Pin::new(&mut self.stream).poll_write(cx, bytes)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if let Err(error) = self.check(cx) {
            return Poll::Ready(Err(error));
        }
        Pin::new(&mut self.stream).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if let Err(error) = self.check(cx) {
            return Poll::Ready(Err(error));
        }
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::serve::Listener as _;
    #[tokio::test]
    async fn cancellation_is_sticky_across_repeated_io_calls() -> io::Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let (stop, stopped) = watch::channel(false);
        let mut listener = Listener::new(listener, stopped);
        let peer = TcpStream::connect(address).await?;
        let (mut connection, _) = listener.accept().await;
        stop.send(true).map_err(|_| io::ErrorKind::BrokenPipe)?;
        for _ in 0..3 {
            assert_eq!(
                std::future::poll_fn(|cx| Pin::new(&mut connection).poll_shutdown(cx))
                    .await
                    .expect_err("cancelled")
                    .kind(),
                io::ErrorKind::ConnectionAborted
            );
            assert_eq!(
                std::future::poll_fn(|cx|Pin::new(&mut connection).poll_write(cx,b"cannot write")).await
                    .expect_err("cancelled")
                    .kind(),
                io::ErrorKind::ConnectionAborted
            );
        }
        drop(peer);
        Ok(())
    }
}
