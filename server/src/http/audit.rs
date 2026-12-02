use crate::Result;
use serde::Serialize;
use std::{
    io::Write,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc::{sync_channel, SyncSender},
        Arc,
    },
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    request_id: String,
    status: u16,
    event: &'static str,
}
#[derive(Clone)]
pub(crate) struct Audit {
    sender: SyncSender<Record>,
    dropped: Arc<AtomicU64>,
}
impl Audit {
    pub fn new() -> Result<Self> {
        let (sender, receiver) = sync_channel::<Record>(256);
        let dropped = Arc::new(AtomicU64::new(0));
        let lost = dropped.clone();
        std::thread::Builder::new()
            .name("aether-http-audit".into())
            .spawn(move || {
                // Stalled stderr never blocks Tokio workers; queue memory is bounded.
                // Only generated IDs/status categories can enter this channel.
                while let Ok(record) = receiver.recv() {
                    let mut stderr = std::io::stderr().lock();
                    let count = lost.swap(0, Ordering::Relaxed);
                    if count > 0
                        && writeln!(
                            stderr,
                            "{}",
                            serde_json::json!({"event":"audit_records_dropped","count":count})
                        )
                        .is_err()
                    {
                        break;
                    }
                    if serde_json::to_writer(&mut stderr, &record).is_err()
                        || writeln!(stderr).is_err()
                    {
                        break;
                    }
                }
            })?;
        Ok(Self { sender, dropped })
    }
    pub fn record(&self, request_id: String, status: u16) {
        self.event(request_id, status, "request_completed");
    }
    pub fn event(&self, request_id: String, status: u16, event: &'static str) {
        if self
            .sender
            .try_send(Record {
                request_id,
                status,
                event,
            })
            .is_err()
        {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn audit_queue_is_bounded_and_records_have_only_generated_diagnostics() {
        let (sender, receiver) = sync_channel(1);
        let audit = Audit {
            sender,
            dropped: Arc::new(AtomicU64::new(0)),
        };
        audit.record("req_server-generated".into(), 401);
        audit.record("req_over_capacity".into(), 429);
        assert_eq!(audit.dropped.load(Ordering::Relaxed), 1);
        let record = receiver.recv().expect("record");
        assert_eq!(
            serde_json::to_value(record).expect("JSON"),
            serde_json::json!({"requestId":"req_server-generated","status":401,"event":"request_completed"})
        );
    }
}
