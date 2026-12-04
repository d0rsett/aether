//! Dropping an active async HTTP future closes its request, including body reads.
use aether_sync::{queue::FailureKind, Error, Result};
use std::{
    future::{poll_fn, Future},
    pin::pin,
    sync::{Arc, Mutex, Weak},
    task::{Poll, Waker},
};

#[derive(Default)]
pub(crate) struct Scope(Mutex<(bool, Vec<Weak<Signal>>)>);
#[derive(Default)]
pub(super) struct Signal(Mutex<(bool, Option<Waker>)>);
impl Scope {
    pub(super) fn active(&self) -> Result<bool> {
        Ok(self
            .0
            .lock()
            .map_err(|_| Error::Invalid)?
            .1
            .iter()
            .any(|entry| entry.strong_count() > 0))
    }
    pub(super) fn register(&self) -> Result<Arc<Signal>> {
        let signal = Arc::new(Signal::default());
        let mut scope = self.0.lock().map_err(|_| Error::Invalid)?;
        if scope.0 {
            return Err(Error::Transport {
                kind: FailureKind::Cancelled,
                retry_after_ms: None,
            });
        }
        let list = &mut scope.1;
        list.retain(|entry| entry.strong_count() > 0);
        list.push(Arc::downgrade(&signal));
        Ok(signal)
    }
    pub(crate) fn cancel(&self) {
        if let Ok(mut scope) = self.0.lock() {
            scope.0 = true;
            for entry in scope.1.drain(..) {
                if let Some(signal) = entry.upgrade() {
                    if let Ok(mut state) = signal.0.lock() {
                        state.0 = true;
                        if let Some(waker) = state.1.take() {
                            waker.wake();
                        }
                    }
                }
            }
        }
    }
    pub(super) fn resume(&self) -> Result<()> {
        self.0.lock().map_err(|_| Error::Invalid)?.0 = false;
        Ok(())
    }
}
impl Drop for Scope {
    fn drop(&mut self) {
        self.cancel();
    }
}
impl Signal {
    pub(super) fn check(&self) -> Result<()> {
        if self.0.lock().map_err(|_| Error::Invalid)?.0 {
            return Err(Error::Transport {
                kind: FailureKind::Cancelled,
                retry_after_ms: None,
            });
        }
        Ok(())
    }
    pub(super) async fn run<T>(&self, future: impl Future<Output = Result<T>>) -> Result<T> {
        let mut future = pin!(future);
        poll_fn(|cx| {
            // Register before polling IO, so cancellation cannot lose a wakeup.
            match self.0.lock() {
                Ok(mut state) => {
                    if state.0 {
                        return Poll::Ready(Err(Error::Transport {
                            kind: FailureKind::Cancelled,
                            retry_after_ms: None,
                        }));
                    }
                    state.1 = Some(cx.waker().clone());
                }
                Err(_) => return Poll::Ready(Err(Error::Invalid)),
            }
            future.as_mut().poll(cx)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::mpsc,
        time::{Duration, Instant},
    };

    #[test]
    fn cancellation_closes_real_requests_before_headers_and_during_body_reads() {
        for body_started in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let (ready, received) = mpsc::channel();
            let (body_seen, body_received) = mpsc::channel();
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    assert_eq!(socket.read(&mut byte).unwrap(), 1);
                    request.push(byte[0]);
                }
                if body_started {
                    socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10000\r\n\r\nx")
                        .unwrap();
                }
                ready.send(()).unwrap();
                match socket.read(&mut [0]) {
                    Ok(0) => {}
                    Err(error)
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::ConnectionReset
                                | std::io::ErrorKind::ConnectionAborted
                        ) => {}
                    other => panic!("cancelled HTTP request did not close: {other:?}"),
                }
            });
            let scope = Scope::default();
            let signal = scope.register().unwrap();
            let client = std::thread::spawn(move || {
                tauri::async_runtime::block_on(signal.run(async {
                    let client = reqwest::Client::builder()
                        .timeout(Duration::from_secs(5))
                        .pool_max_idle_per_host(0)
                        .build()
                        .unwrap();
                    let mut response = client
                        .get(format!("http://{address}/held"))
                        .send()
                        .await
                        .map_err(|_| Error::Invalid)?;
                    if body_started {
                        assert!(response
                            .chunk()
                            .await
                            .map_err(|_| Error::Invalid)?
                            .is_some());
                        body_seen.send(()).unwrap();
                    }
                    while response
                        .chunk()
                        .await
                        .map_err(|_| Error::Invalid)?
                        .is_some()
                    {}
                    Ok(())
                }))
            });
            received.recv_timeout(Duration::from_secs(3)).unwrap();
            if body_started {
                body_received.recv_timeout(Duration::from_secs(3)).unwrap();
            }
            let started = Instant::now();
            scope.cancel();
            assert!(matches!(
                client.join().unwrap(),
                Err(Error::Transport {
                    kind: FailureKind::Cancelled,
                    ..
                })
            ));
            server.join().unwrap();
            assert!(started.elapsed() < Duration::from_secs(2));
            // A new action after resume receives a fresh cancellation scope entry.
            assert!(scope.register().is_err());
            scope.resume().unwrap();
            let next = scope.register().unwrap();
            assert_eq!(
                tauri::async_runtime::block_on(next.run(async { Ok(7) })).unwrap(),
                7
            );
        }
    }
}
