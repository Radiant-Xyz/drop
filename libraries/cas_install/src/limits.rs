use std::sync::LazyLock;

#[derive(serde::Deserialize)]
pub struct TransferLimits {
    pub tree_json_bytes: u64,
    pub recipe_json_bytes: u64,
    pub recipe_batch_json_bytes: u64,
    pub object_batch_wire_bytes: u64,
    pub client_batch_raw_bytes: u64,
}

pub static TRANSFER_LIMITS: LazyLock<TransferLimits> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../transfer-limits.json"))
        .expect("compiled CAS transfer limits must be valid JSON")
});
