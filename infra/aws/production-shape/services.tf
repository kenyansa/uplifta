# Our services: which others each one calls, its settings, and which secrets it
# reads. scripts/aws-production.test.ts holds this list against the code.
#
#   calls     whom it may reach. Gives it their address, and opens their port to it.
#   settings  plain environment variables
#   secrets   keys in the service's own secret, besides those that all have
#   copies    how many run. Two where that is tried by tests: the gateway keeps
#             nothing, and the chaos suite runs payout-svc in several copies.

locals {
  ports = {
    api-gateway    = 4000
    donation-svc   = 4001
    ledger-svc     = 4002
    risk-svc       = 4003
    payout-svc     = 4004
    registry-svc   = 4005
    vault-svc      = 4006
    recon-svc      = 4007
    audit-svc      = 4008
    notify-svc     = 4009
    insights-svc   = 4010
    rail-simulator = 4011
    signin-svc     = 4012
  }

  site_urls = { for app in ["connect", "admin", "field"] : app => "https://${app}.${var.domain}" }

  services = {
    api-gateway = {
      calls = [
        "audit-svc", "donation-svc", "insights-svc", "ledger-svc", "notify-svc", "payout-svc",
        "rail-simulator", "recon-svc", "registry-svc", "risk-svc", "signin-svc", "vault-svc",
      ]
      copies = 2
      settings = {
        AUTH_ISSUER   = "https://${aws_cognito_user_pool.staff.endpoint}"
        AUTH_JWKS_URL = "https://${aws_cognito_user_pool.staff.endpoint}/.well-known/jwks.json"
        CORS_ORIGINS  = join(",", values(local.site_urls))
        # The load balancer and CloudFront's way in, which name the caller.
        TRUSTED_PROXIES = aws_vpc.main.cidr_block
      }
      secrets = []
    }
    donation-svc = {
      calls  = ["ledger-svc", "risk-svc"]
      copies = 1
      settings = {
        PUBLIC_CALLBACK_BASE_URL = local.site_urls["connect"]
        REFUND_WINDOW_HOURS      = "48"
      }
      secrets = [
        "DONATION_SEALING_KEY", "PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET", "PAYPAL_WEBHOOK_ID",
        "DARAJA_CONSUMER_KEY", "DARAJA_CONSUMER_SECRET", "DARAJA_INITIATOR_NAME",
        "DARAJA_INITIATOR_PASSWORD", "DARAJA_SHORTCODE", "DARAJA_PASSKEY",
      ]
    }
    ledger-svc = {
      calls    = []
      copies   = 1
      settings = { FX_PROVIDER = "" }
      secrets  = ["DATABASE_OWNER_URL"]
    }
    risk-svc = {
      calls    = []
      copies   = 1
      settings = {}
      secrets  = []
    }
    payout-svc = {
      calls  = ["ledger-svc", "rail-simulator", "registry-svc", "risk-svc", "vault-svc"]
      copies = 2
      settings = {
        PAYOUT_SECOND_APPROVER_ABOVE_USD = "600"
        PAYOUT_REVIEW_AFTER_MINUTES      = "360"
        PAYOUT_SANDBOXES                 = ""
        PUBLIC_CALLBACK_BASE_URL         = local.site_urls["connect"]
        RAIL_CALLBACK_BASE_URL           = "http://payout-svc:4004/rail-callbacks"
      }
      secrets = [
        "RABBITMQ_URL", "RAIL_SIMULATOR_SECRET",
        "DARAJA_CONSUMER_KEY", "DARAJA_CONSUMER_SECRET", "DARAJA_INITIATOR_NAME",
        "DARAJA_INITIATOR_PASSWORD", "DARAJA_B2C_SHORTCODE",
        "MTN_MOMO_DISBURSEMENT_SUBSCRIPTION_KEY", "MTN_MOMO_API_USER", "MTN_MOMO_API_KEY",
        "VODACOM_MPESA_API_KEY", "VODACOM_MPESA_PUBLIC_KEY",
      ]
    }
    registry-svc = {
      calls    = ["ledger-svc", "payout-svc", "rail-simulator", "vault-svc"]
      copies   = 1
      settings = {}
      secrets  = []
    }
    vault-svc = {
      calls    = []
      copies   = 1
      settings = {}
      secrets  = []
    }
    recon-svc = {
      calls    = ["ledger-svc", "payout-svc", "rail-simulator"]
      copies   = 1
      settings = { PAYOUT_SANDBOXES = "" }
      secrets  = []
    }
    audit-svc = {
      calls  = []
      copies = 1
      settings = {
        AUDIT_ANCHOR_BUCKET = aws_s3_bucket.anchors.bucket
        AUDIT_ANCHOR_PREFIX = "production"
      }
      secrets = ["DATABASE_OWNER_URL"]
    }
    notify-svc = {
      calls  = ["donation-svc", "registry-svc", "vault-svc"]
      copies = 1
      settings = {
        CONNECT_URL             = local.site_urls["connect"]
        EMAIL_FROM              = "Uplifta <hello@${var.domain}>"
        BENEFICIARY_HELP_NUMBER = var.help_number
        BENEFICIARY_USSD_CODE   = var.ussd_code
        SMS_PROVIDER            = "africastalking"
        SMS_SANDBOX_PHONE       = ""
      }
      secrets = [
        "SMTP_URL", "BENEFICIARY_CALLBACK_SECRET", "AFRICASTALKING_USERNAME", "AFRICASTALKING_API_KEY",
      ]
    }
    insights-svc = {
      calls    = ["donation-svc"]
      copies   = 1
      settings = {}
      secrets  = []
    }
    rail-simulator = {
      calls    = ["payout-svc"]
      copies   = 1
      settings = { RAIL_CALLBACK_BASE_URL = "http://payout-svc:4004/rail-callbacks" }
      secrets  = ["RAIL_SIMULATOR_SECRET"]
    }
    signin-svc = {
      calls    = ["notify-svc"]
      copies   = 1
      settings = { CONNECT_URL = local.site_urls["connect"] }
      secrets  = ["SIGNIN_SEALING_KEY"]
    }
  }

  # Who may read and write which topic, made from packages/contracts by
  # `npm run aws:kafka-access`. A test fails if the two differ (ADR-0016).
  kafka = jsondecode(file("${path.module}/kafka-access.json"))

  uses_redis = ["api-gateway", "payout-svc"]

  # One entry for each pair of a caller and whom it calls.
  calls = merge([
    for caller, service in local.services : {
      for callee in service.calls : "${caller} to ${callee}" => { caller = caller, callee = callee }
    }
  ]...)

  environment = {
    for name, service in local.services : name => merge(
      {
        NODE_ENV                    = "production"
        LOG_LEVEL                   = "info"
        PORT                        = tostring(local.ports[name])
        SERVICE_PUBLIC_KEYS         = var.service_public_keys
        OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318"
      },
      contains(keys(local.kafka), name) ? {
        KAFKA_BROKERS = aws_msk_serverless_cluster.events.bootstrap_brokers_sasl_iam
        KAFKA_SIGN_IN = "iam"
        AWS_REGION    = var.region
      } : {},
      # Plain here, encrypted on the way: the proxies of Service Connect see to it.
      {
        for callee in service.calls :
        "${upper(replace(callee, "-", "_"))}_URL" => "http://${callee}:${local.ports[callee]}"
      },
      service.settings,
    )
  }

  # Where each secret is: in the service's own, or in the one of Redis.
  secrets = {
    for name, service in local.services : name => merge(
      {
        for key in concat(["DATABASE_URL", "SERVICE_PRIVATE_KEY"], service.secrets) :
        key => "${aws_secretsmanager_secret.service[name].arn}:${key}::"
      },
      contains(local.uses_redis, name) ? { REDIS_URL = aws_secretsmanager_secret.redis.arn } : {},
    )
  }
}
