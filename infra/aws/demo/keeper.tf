# The keeper: one function that stops the instance after max_hours, and shows
# the "asleep" page whenever the instance stops, whoever stopped it.

data "archive_file" "keeper" {
  type        = "zip"
  source_file = "${path.module}/keeper/index.mjs"
  output_path = "${path.module}/.terraform/keeper.zip"
}

data "aws_iam_policy_document" "keeper_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "keeper" {
  # EC2 cannot limit this one to an instance.
  statement {
    sid       = "SeeInstance"
    actions   = ["ec2:DescribeInstances"]
    resources = ["*"]
  }

  statement {
    sid       = "StopInstance"
    actions   = ["ec2:StopInstances"]
    resources = [aws_instance.stack.arn]
  }

  # The pages carry the provider's tags, and S3 copies no tagged object for
  # somebody who may not read and write tags.
  statement {
    sid       = "ReadAsleepPage"
    actions   = ["s3:GetObject", "s3:GetObjectTagging"]
    resources = [for bucket in aws_s3_bucket.site : "${bucket.arn}/asleep.html"]
  }

  statement {
    sid       = "ShowAsleepPage"
    actions   = ["s3:PutObject", "s3:PutObjectTagging"]
    resources = [for bucket in aws_s3_bucket.site : "${bucket.arn}/index.html"]
  }

  statement {
    sid       = "WriteLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.keeper.arn}:*"]
  }
}

resource "aws_iam_role" "keeper" {
  name               = "uplifta-demo-keeper"
  assume_role_policy = data.aws_iam_policy_document.keeper_assume.json
}

resource "aws_iam_role_policy" "keeper" {
  name   = "uplifta-demo"
  role   = aws_iam_role.keeper.id
  policy = data.aws_iam_policy_document.keeper.json
}

resource "aws_cloudwatch_log_group" "keeper" {
  name              = "/aws/lambda/uplifta-demo-keeper"
  retention_in_days = 7
}

resource "aws_lambda_function" "keeper" {
  function_name    = "uplifta-demo-keeper"
  role             = aws_iam_role.keeper.arn
  runtime          = "nodejs24.x"
  handler          = "index.handler"
  filename         = data.archive_file.keeper.output_path
  source_code_hash = data.archive_file.keeper.output_base64sha256
  timeout          = 30
  memory_size      = 256

  environment {
    variables = {
      INSTANCE_ID = aws_instance.stack.id
      MAX_HOURS   = tostring(var.max_hours)
      SITES       = join(",", [for bucket in aws_s3_bucket.site : bucket.bucket])
    }
  }

  depends_on = [aws_cloudwatch_log_group.keeper, aws_iam_role_policy.keeper]
}

resource "aws_cloudwatch_event_rule" "clock" {
  name                = "uplifta-demo-clock"
  description         = "Has the demo run for too long?"
  schedule_expression = "rate(10 minutes)"
}

resource "aws_cloudwatch_event_rule" "stopped" {
  name        = "uplifta-demo-stopped"
  description = "The demo's instance stops"

  event_pattern = jsonencode({
    source      = ["aws.ec2"]
    detail-type = ["EC2 Instance State-change Notification"]
    detail = {
      instance-id = [aws_instance.stack.id]
      state       = ["stopping", "stopped"]
    }
  })
}

locals {
  keeper_rules = {
    clock   = aws_cloudwatch_event_rule.clock
    stopped = aws_cloudwatch_event_rule.stopped
  }
}

resource "aws_cloudwatch_event_target" "keeper" {
  for_each = local.keeper_rules

  rule = each.value.name
  arn  = aws_lambda_function.keeper.arn
}

resource "aws_lambda_permission" "keeper" {
  for_each = local.keeper_rules

  statement_id  = "rule-${each.key}"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.keeper.function_name
  principal     = "events.amazonaws.com"
  source_arn    = each.value.arn
}
