# What each service may do in AWS. Two roles for each: ECS starts the task with
# one, which reads that service's secrets only; the service runs with the other.

resource "aws_kms_key" "secrets" {
  description             = "Uplifta: Secrets Manager, and certificates between services"
  enable_key_rotation     = true
  deletion_window_in_days = 30
}

# The master key of beneficiaries' data (§5.5). Only vault-svc may use it.
resource "aws_kms_key" "pii" {
  description             = "Uplifta: wraps the keys that personal data is encrypted with"
  enable_key_rotation     = true
  deletion_window_in_days = 30
}

# The blind index's key. AWS does not turn keys of this kind, nor may it: the
# same value must always give the same hash.
resource "aws_kms_key" "blind_index" {
  description              = "Uplifta: keyed hashes, to find an ID or a phone again"
  key_usage                = "GENERATE_VERIFY_MAC"
  customer_master_key_spec = "HMAC_256"
  deletion_window_in_days  = 30
}

# Filled by hand, never by Terraform: its state would keep them in the clear.
resource "aws_secretsmanager_secret" "service" {
  for_each = local.services

  name       = "uplifta/${each.key}"
  kms_key_id = aws_kms_key.secrets.arn
}

data "aws_iam_policy_document" "ecs_tasks" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

# --- Starting a task -------------------------------------------------------------

resource "aws_iam_role" "start" {
  for_each = local.services

  name               = "uplifta-start-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks.json
}

resource "aws_iam_role_policy_attachment" "start" {
  for_each = local.services

  role       = aws_iam_role.start[each.key].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "start" {
  for_each = local.services

  name = "own-secrets"
  role = aws_iam_role.start[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = concat(
          [aws_secretsmanager_secret.service[each.key].arn],
          contains(local.uses_redis, each.key) ? [aws_secretsmanager_secret.redis.arn] : [],
        )
      },
      {
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = aws_kms_key.secrets.arn
      },
    ]
  })
}

# --- Running: Kafka by the table, and what only one service needs ------------------

resource "aws_iam_role" "run" {
  for_each = local.services

  name               = "uplifta-run-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks.json
}

locals {
  # arn:aws:kafka:<region>:<account>:cluster/<name>/<id>, and so on for its topics.
  kafka_topics = replace(aws_msk_serverless_cluster.events.arn, ":cluster/", ":topic/")
  kafka_groups = replace(aws_msk_serverless_cluster.events.arn, ":cluster/", ":group/")

  kafka_statements = {
    for name, rights in local.kafka : name => concat(
      [{
        Effect   = "Allow"
        Action   = concat(["kafka-cluster:Connect"], length(rights.writes) > 0 ? ["kafka-cluster:WriteDataIdempotently"] : [])
        Resource = [aws_msk_serverless_cluster.events.arn]
      }],
      length(rights.writes) > 0 ? [{
        Effect   = "Allow"
        Action   = ["kafka-cluster:DescribeTopic", "kafka-cluster:WriteData"]
        Resource = [for topic in rights.writes : "${local.kafka_topics}/${topic}"]
      }] : [],
      length(rights.reads) > 0 ? [{
        Effect   = "Allow"
        Action   = ["kafka-cluster:DescribeTopic", "kafka-cluster:ReadData"]
        Resource = [for topic in rights.reads : "${local.kafka_topics}/${topic}"]
      }] : [],
      # Its own group, and those that it makes to build its figures anew.
      rights.groups != null ? [{
        Effect   = "Allow"
        Action   = ["kafka-cluster:DescribeGroup", "kafka-cluster:AlterGroup"]
        Resource = ["${local.kafka_groups}/${rights.groups}*"]
      }] : [],
    )
  }

  own_statements = {
    vault-svc = [
      {
        Effect   = "Allow"
        Action   = ["kms:Encrypt", "kms:Decrypt", "kms:ReEncryptFrom", "kms:ReEncryptTo", "kms:DescribeKey"]
        Resource = [aws_kms_key.pii.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["kms:GenerateMac"]
        Resource = [aws_kms_key.blind_index.arn]
      },
    ]
    audit-svc = [
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject"]
        Resource = ["${aws_s3_bucket.anchors.arn}/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = [aws_s3_bucket.anchors.arn]
      },
    ]
  }
}

resource "aws_iam_role_policy" "run" {
  for_each = local.services

  name = "own-work"
  role = aws_iam_role.run[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      # The collector beside it sends traces.
      [{
        Effect   = "Allow"
        Action   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"]
        Resource = ["*"]
      }],
      lookup(local.kafka_statements, each.key, []),
      lookup(local.own_statements, each.key, []),
    )
  })
}
