use aether_protocol::{decode_json, encode_json, DecodeError, Message, PROTOCOL_VERSION};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fixtures {
    protocol_version: u32,
    valid: Vec<Valid>,
    invalid: Vec<Invalid>,
    invalid_json: Vec<InvalidJson>,
}
#[derive(Deserialize)]
struct Valid {
    name: String,
    envelope: Value,
}
#[derive(Deserialize)]
struct Invalid {
    name: String,
    envelope: Value,
    error: String,
}
#[derive(Deserialize)]
struct InvalidJson {
    name: String,
    json: String,
    error: String,
}

#[test]
fn shared_wire_fixtures_validate_and_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
    let fixtures: Fixtures =
        serde_json::from_str(include_str!("../../../fixtures/protocol/v2.json"))?;
    assert_eq!(fixtures.protocol_version, PROTOCOL_VERSION);
    for case in fixtures.valid {
        let parsed = decode_json(&serde_json::to_string(&case.envelope)?)
            .unwrap_or_else(|e| panic!("Valid fixture {}: {e}", case.name));
        let encoded = encode_json(&parsed)?;
        assert_eq!(
            serde_json::from_str::<Value>(&encoded)?,
            case.envelope,
            "{}",
            case.name
        );
        assert_eq!(decode_json(&encoded)?, parsed, "{}", case.name);
    }
    for case in fixtures.invalid {
        let error = decode_json(&serde_json::to_string(&case.envelope)?)
            .expect_err(&format!("Invalid fixture accepted: {}", case.name));
        assert_error(&error, &case.error, &case.name);
    }
    for case in fixtures.invalid_json {
        let error = decode_json(&case.json).expect_err(&case.name);
        assert_error(&error, &case.error, &case.name);
    }
    Ok(())
}

fn assert_error(error: &DecodeError, expected: &str, name: &str) {
    let code = match error {
        DecodeError::InvalidMessage(_) => "invalid_message",
        DecodeError::UnsupportedProtocol(_) => "unsupported_protocol",
    };
    assert_eq!(code, expected, "{name}");
}

#[test]
fn integral_json_numbers_match_javascript_and_counters_remain_strings(
) -> Result<(), Box<dyn std::error::Error>> {
    let json = r#"{"protocolVersion":2e0,"message":{"type":"error","error":{"code":"rate_limited","retryAfterMs":1.0}}}"#;
    let parsed = decode_json(json)?;
    assert_eq!(parsed.protocol_version, PROTOCOL_VERSION);
    assert!(matches!(parsed.message, Message::Error { .. }));
    assert!(encode_json(&parsed)?.contains("\"retryAfterMs\":1"));
    Ok(())
}

#[test]
fn oversized_wire_message_is_rejected_before_parsing() {
    let json = " ".repeat(aether_protocol::MAX_JSON_BYTES + 1);
    assert!(matches!(
        decode_json(&json),
        Err(DecodeError::InvalidMessage(_))
    ));
}
