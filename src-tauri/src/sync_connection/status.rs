use aether_sync::queue::FailureKind;
use serde::Serialize;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionPhase {
    Local,
    Connecting,
    Syncing,
    Ready,
    Offline,
    Paused,
    Conflict,
    Error,
}
#[derive(Default)]
pub(super) struct PhaseState {
    pub connected: bool,
    pub active: bool,
    pub paused: bool,
    pub credential: bool,
    pub failure: Option<FailureKind>,
    pub conflicts: bool,
    pub error: bool,
}
pub(super) fn phase(state: PhaseState) -> ConnectionPhase {
    if !state.connected {
        return if state.active {
            ConnectionPhase::Connecting
        } else {
            ConnectionPhase::Local
        };
    }
    if state.failure == Some(FailureKind::Authentication) {
        return ConnectionPhase::Error;
    }
    if state.paused {
        return ConnectionPhase::Paused;
    }
    if state.active {
        return ConnectionPhase::Syncing;
    }
    if !state.credential {
        return ConnectionPhase::Error;
    }
    if state.failure == Some(FailureKind::Temporary) {
        return ConnectionPhase::Offline;
    }
    if state
        .failure
        .is_some_and(|kind| !matches!(kind, FailureKind::Conflict | FailureKind::Cancelled))
        || state.error
    {
        return ConnectionPhase::Error;
    }
    if state.conflicts || state.failure == Some(FailureKind::Conflict) {
        return ConnectionPhase::Conflict;
    }
    ConnectionPhase::Ready
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn status_distinguishes_local_activity_offline_pause_conflicts_and_revocation() {
        let connected = || PhaseState {
            connected: true,
            credential: true,
            ..Default::default()
        };
        assert_eq!(phase(PhaseState::default()), ConnectionPhase::Local);
        assert_eq!(
            phase(PhaseState {
                active: true,
                ..Default::default()
            }),
            ConnectionPhase::Connecting
        );
        assert_eq!(phase(connected()), ConnectionPhase::Ready);
        assert_eq!(
            phase(PhaseState {
                active: true,
                ..connected()
            }),
            ConnectionPhase::Syncing
        );
        assert_eq!(
            phase(PhaseState {
                failure: Some(FailureKind::Temporary),
                ..connected()
            }),
            ConnectionPhase::Offline
        );
        assert_eq!(
            phase(PhaseState {
                paused: true,
                failure: Some(FailureKind::Temporary),
                ..connected()
            }),
            ConnectionPhase::Paused
        );
        assert_eq!(
            phase(PhaseState {
                conflicts: true,
                ..connected()
            }),
            ConnectionPhase::Conflict
        );
        assert_eq!(
            phase(PhaseState {
                paused: true,
                failure: Some(FailureKind::Authentication),
                ..connected()
            }),
            ConnectionPhase::Error
        );
        assert_eq!(
            phase(PhaseState {
                error: true,
                ..connected()
            }),
            ConnectionPhase::Error
        );
    }
}
