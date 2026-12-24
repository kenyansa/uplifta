# An email at $5 and at $10 in a month (§14.2), for the whole account. Credits
# are left out of the sum: with them it would stay at zero, and say nothing,
# until the day they had run out.

resource "aws_budgets_budget" "monthly" {
  name         = "uplifta-demo"
  budget_type  = "COST"
  limit_amount = "10"
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_types {
    include_credit = false
    include_refund = false
  }

  dynamic "notification" {
    for_each = toset(["5", "10"])

    content {
      comparison_operator        = "GREATER_THAN"
      notification_type          = "ACTUAL"
      threshold                  = tonumber(notification.value)
      threshold_type             = "ABSOLUTE_VALUE"
      subscriber_email_addresses = [var.alert_email]
    }
  }
}
