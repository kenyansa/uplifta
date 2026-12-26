output "sites" {
  description = "Where the three apps are."
  value       = local.site_urls
}

output "database_admin_secret" {
  description = "RDS's own secret with the master password, for the setup."
  value       = aws_db_instance.main.master_user_secret[0].secret_arn
}

output "service_secrets" {
  description = "The secrets to fill, and the keys that each needs."
  value = {
    for name, service in local.services :
    aws_secretsmanager_secret.service[name].name => concat(["DATABASE_URL", "SERVICE_PRIVATE_KEY"], service.secrets)
  }
}
