//! Connection health contains only a classified failure, never transport bodies.
use crate::{queue::FailureKind, Binding, Error, Result, Store};
use rusqlite::{params, OptionalExtension};
impl Store {
    pub fn connection_failure(&self, binding: &Binding) -> Result<Option<FailureKind>> {
        self.require_saved_binding(binding)?;
        let value: Option<String> = self
            .db
            .query_row(
                "SELECT failure_json FROM connection_state WHERE binding_id=?1",
                [&binding.id],
                |row| row.get(0),
            )
            .optional()?;
        value
            .map(|json| serde_json::from_str(&json).map_err(|_| Error::Invalid))
            .transpose()
    }
    pub fn connection_failed(&self, binding: &Binding, kind: FailureKind) -> Result<()> {
        self.require_saved_binding(binding)?;
        self.db.execute("INSERT INTO connection_state VALUES(?1,?2) ON CONFLICT(binding_id) DO UPDATE SET failure_json=excluded.failure_json",params![binding.id,serde_json::to_string(&kind).map_err(|_|Error::Invalid)?])?;
        Ok(())
    }
    pub fn connection_ready(&self, binding: &Binding) -> Result<()> {
        self.require_saved_binding(binding)?;
        self.db.execute(
            "DELETE FROM connection_state WHERE binding_id=?1",
            [&binding.id],
        )?;
        Ok(())
    }
}
