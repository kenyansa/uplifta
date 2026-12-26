# Staff sign in with Cognito instead of Keycloak. Donors do not: signin-svc
# sends them a link (D24). The gateway cannot read Cognito's tokens yet, see
# README.md.

resource "aws_cognito_user_pool" "staff" {
  name                = "uplifta-staff"
  user_pool_tier      = "PLUS"
  deletion_protection = "ACTIVE"

  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  # Nobody signs themselves up.
  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  # A second factor always, from an app and never by SMS.
  mfa_configuration = "ON"
  software_token_mfa_configuration {
    enabled = true
  }

  password_policy {
    minimum_length                   = 12
    require_lowercase                = false
    require_uppercase                = false
    require_numbers                  = false
    require_symbols                  = false
    temporary_password_validity_days = 2
  }

  # Also refuses passwords known from leaks.
  user_pool_add_ons {
    advanced_security_mode = "ENFORCED"
  }

  # Where somebody may work. Lists, with commas between; `*` is everywhere.
  schema {
    name                = "countries"
    attribute_data_type = "String"
    mutable             = true
    string_attribute_constraints {
      max_length = "200"
    }
  }
  schema {
    name                = "programmes"
    attribute_data_type = "String"
    mutable             = true
    string_attribute_constraints {
      max_length = "2048"
    }
  }
}

locals {
  # STAFF_ROLES in packages/auth.
  staff_roles = [
    "field_officer", "verifier", "programme_manager", "finance_maker", "finance_approver",
    "risk_analyst", "auditor", "admin", "integrity_officer",
  ]
}

resource "aws_cognito_user_group" "role" {
  for_each = toset(local.staff_roles)

  name         = each.key
  user_pool_id = aws_cognito_user_pool.staff.id
}

resource "aws_cognito_user_pool_domain" "staff" {
  domain       = "uplifta-${data.aws_caller_identity.current.account_id}"
  user_pool_id = aws_cognito_user_pool.staff.id
}

# In the browser, so without a secret: a code, and PKCE, which Cognito takes
# from whoever sends it.
resource "aws_cognito_user_pool_client" "app" {
  for_each = toset(["admin", "field"])

  name         = "${each.key}-web"
  user_pool_id = aws_cognito_user_pool.staff.id

  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = ["${local.site_urls[each.key]}/auth/callback"]
  logout_urls                          = [local.site_urls[each.key]]

  access_token_validity  = 5
  id_token_validity      = 5
  refresh_token_validity = 10
  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "hours"
  }

  enable_token_revocation       = true
  prevent_user_existence_errors = "ENABLED"

  # Nobody widens their own scope: countries and programmes are not writable.
  read_attributes  = ["email", "custom:countries", "custom:programmes"]
  write_attributes = ["email"]
}
