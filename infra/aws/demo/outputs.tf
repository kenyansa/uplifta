output "region" {
  value = var.region
}

output "instance_id" {
  value = aws_instance.stack.id
}

output "urls" {
  description = "Where the apps are, and where staff sign in."
  value = merge(
    { for name, site in aws_cloudfront_distribution.site : name => "https://${site.domain_name}" },
    { auth = "https://${aws_cloudfront_distribution.auth.domain_name}" },
  )
}

output "site_buckets" {
  description = "Where each app's built files go. Its index.html goes in as app.html."
  value       = { for name, bucket in aws_s3_bucket.site : name => bucket.bucket }
}

output "kms_key" {
  value = aws_kms_alias.main.name
}

output "deploy_role" {
  description = "For GitHub: gh variable set AWS_DEPLOY_ROLE --body <this>"
  value       = aws_iam_role.deploy.arn
}
