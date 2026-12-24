# One key, for secrets here and for Vault's own seal, and the settings the
# instance reads. Terraform never holds a secret: its state file would keep it
# in the clear. Secrets are put under /uplifta/demo/secret by a script.

data "aws_caller_identity" "current" {}

locals {
  parameters     = "/uplifta/demo"
  parameters_arn = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter${local.parameters}"

  config = {
    connect-url   = "https://${aws_cloudfront_distribution.site["connect"].domain_name}"
    admin-url     = "https://${aws_cloudfront_distribution.site["admin"].domain_name}"
    field-url     = "https://${aws_cloudfront_distribution.site["field"].domain_name}"
    auth-url      = "https://${aws_cloudfront_distribution.auth.domain_name}"
    anchor-bucket = aws_s3_bucket.anchors.bucket
    kms-key       = aws_kms_key.main.arn
    instance-id   = aws_instance.stack.id
    images        = aws_ecr_repository.images.repository_url
    log-group     = aws_cloudwatch_log_group.stack.name

    connect-bucket = aws_s3_bucket.site["connect"].bucket
    admin-bucket   = aws_s3_bucket.site["admin"].bucket
    field-bucket   = aws_s3_bucket.site["field"].bucket
  }
}

resource "aws_kms_key" "main" {
  description             = "Uplifta demo: secrets, and Vault's seal"
  enable_key_rotation     = true
  deletion_window_in_days = 7
}

resource "aws_kms_alias" "main" {
  name          = "alias/uplifta-demo"
  target_key_id = aws_kms_key.main.key_id
}

resource "aws_ssm_parameter" "config" {
  for_each = local.config

  name  = "${local.parameters}/config/${each.key}"
  type  = "String"
  value = each.value
}
