# Where data is kept: Postgres, Kafka, RabbitMQ, Redis and the audit anchors.
# All encrypted with our own key, and reached only over TLS.

resource "aws_kms_key" "data" {
  description             = "Uplifta: data stores and logs"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.data_key.json
}

data "aws_iam_policy_document" "data_key" {
  statement {
    sid       = "AccountDecides"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"]
    }
  }
  statement {
    sid       = "Logs"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:DescribeKey"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["logs.${var.region}.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "kms:EncryptionContext:aws:logs:arn"
      values   = ["arn:aws:logs:${var.region}:${data.aws_caller_identity.current.account_id}:log-group:/uplifta/*"]
    }
  }
}

resource "aws_kms_alias" "data" {
  name          = "alias/uplifta-data"
  target_key_id = aws_kms_key.data.key_id
}

# --- Postgres: one instance; each service has its own database and role --------

resource "aws_db_subnet_group" "main" {
  name       = "uplifta"
  subnet_ids = [for subnet in aws_subnet.data : subnet.id]
}

resource "aws_db_parameter_group" "main" {
  name   = "uplifta-postgres16"
  family = "postgres16"

  # Nobody gets in without TLS.
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
}

resource "aws_db_instance" "main" {
  identifier     = "uplifta"
  engine         = "postgres"
  engine_version = "16"
  instance_class = "db.m7g.large"

  allocated_storage     = 100
  max_allocated_storage = 1000
  storage_type          = "gp3"
  storage_encrypted     = true
  kms_key_id            = aws_kms_key.data.arn

  # RDS makes the master password, keeps it in Secrets Manager and changes it.
  # Only the setup uses it, never a service.
  username                    = "uplifta_admin"
  manage_master_user_password = true

  multi_az               = true
  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.store["postgres"].id]
  parameter_group_name   = aws_db_parameter_group.main.name
  publicly_accessible    = false

  backup_retention_period         = 35
  copy_tags_to_snapshot           = true
  deletion_protection             = true
  skip_final_snapshot             = false
  final_snapshot_identifier       = "uplifta-final"
  performance_insights_enabled    = true
  performance_insights_kms_key_id = aws_kms_key.data.arn
}

# --- Kafka ---------------------------------------------------------------------

resource "aws_msk_serverless_cluster" "events" {
  cluster_name = "uplifta"

  vpc_config {
    subnet_ids         = [for subnet in aws_subnet.data : subnet.id]
    security_group_ids = [aws_security_group.store["kafka"].id]
  }

  # The only sign-in that it has. What each service may do is in access.tf.
  client_authentication {
    sasl {
      iam {
        enabled = true
      }
    }
  }
}

# --- RabbitMQ ------------------------------------------------------------------

resource "aws_mq_broker" "work" {
  broker_name                = "uplifta"
  engine_type                = "RabbitMQ"
  engine_version             = "4.2"
  host_instance_type         = "mq.m7g.large"
  deployment_mode            = "CLUSTER_MULTI_AZ"
  auto_minor_version_upgrade = true
  publicly_accessible        = false
  subnet_ids                 = [for subnet in aws_subnet.data : subnet.id]
  security_groups            = [aws_security_group.store["rabbitmq"].id]

  encryption_options {
    use_aws_owned_key = false
    kms_key_id        = aws_kms_key.data.arn
  }

  logs {
    general = true
  }

  # The administrator, for people. payout-svc has a user of its own (ADR-0016),
  # which Amazon MQ lets only RabbitMQ itself make: see README.md.
  user {
    username = "uplifta-admin"
    password = var.rabbitmq_first_password
  }

  lifecycle {
    ignore_changes = [user]
  }
}

# --- Redis ---------------------------------------------------------------------

resource "aws_elasticache_subnet_group" "main" {
  name       = "uplifta"
  subnet_ids = [for subnet in aws_subnet.data : subnet.id]
}

# Never in Terraform's state: made on the way, and written to the two places
# that need it.
ephemeral "random_password" "redis" {
  length  = 48
  special = false
}

resource "aws_elasticache_replication_group" "main" {
  replication_group_id       = "uplifta"
  description                = "Rate limits, and the pace of each payment rail"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = "cache.t4g.small"
  num_cache_clusters         = 2
  automatic_failover_enabled = true
  multi_az_enabled           = true

  subnet_group_name          = aws_elasticache_subnet_group.main.name
  security_group_ids         = [aws_security_group.store["redis"].id]
  at_rest_encryption_enabled = true
  kms_key_id                 = aws_kms_key.data.arn
  transit_encryption_enabled = true
  transit_encryption_mode    = "required"

  auth_token_wo         = ephemeral.random_password.redis.result
  auth_token_wo_version = 1
}

resource "aws_secretsmanager_secret" "redis" {
  name       = "uplifta/redis-url"
  kms_key_id = aws_kms_key.secrets.arn
}

resource "aws_secretsmanager_secret_version" "redis" {
  secret_id                = aws_secretsmanager_secret.redis.id
  secret_string_wo         = "rediss://:${ephemeral.random_password.redis.result}@${aws_elasticache_replication_group.main.primary_endpoint_address}:6379"
  secret_string_wo_version = 1
}

# --- The audit chain's daily anchors (§5.7) --------------------------------------
# In compliance mode nobody can change or delete one before its time is over.

resource "aws_s3_bucket" "anchors" {
  bucket_prefix       = "uplifta-anchors-"
  object_lock_enabled = true
}

resource "aws_s3_bucket_versioning" "anchors" {
  bucket = aws_s3_bucket.anchors.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_object_lock_configuration" "anchors" {
  bucket = aws_s3_bucket.anchors.id

  rule {
    default_retention {
      mode = "COMPLIANCE"
      days = var.anchor_retention_days
    }
  }

  depends_on = [aws_s3_bucket_versioning.anchors]
}

resource "aws_s3_bucket_public_access_block" "anchors" {
  bucket = aws_s3_bucket.anchors.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
