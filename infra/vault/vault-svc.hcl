# What vault-svc may do with Vault's keys: use them, never read, change or rotate them.
path "transit/encrypt/pii" {
  capabilities = ["update"]
}
path "transit/decrypt/pii" {
  capabilities = ["update"]
}
path "transit/rewrap/pii" {
  capabilities = ["update"]
}
path "transit/hmac/pii-index" {
  capabilities = ["update"]
}
# The key's version and dates. Vault never gives out the key itself.
path "transit/keys/pii" {
  capabilities = ["read"]
}
