# `terraform test`: AWS is made up, so no account is needed and nothing is built.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["eu-west-1a"] }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_resource "aws_instance" {
    defaults = {
      id          = "i-0123456789abcdef0"
      arn         = "arn:aws:ec2:eu-west-1:123456789012:instance/i-0123456789abcdef0"
      private_dns = "ip-10-20-0-10.eu-west-1.compute.internal"
    }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/uplifta-demo" }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:eu-west-1:123456789012:repository/uplifta-demo" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-west-1:123456789012:key/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:eu-west-1:123456789012:function:uplifta-demo-keeper" }
  }
  mock_resource "aws_cloudwatch_event_rule" {
    defaults = { arn = "arn:aws:events:eu-west-1:123456789012:rule/uplifta-demo" }
  }
  mock_resource "aws_cloudfront_function" {
    defaults = { arn = "arn:aws:cloudfront::123456789012:function/uplifta-demo" }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      arn         = "arn:aws:cloudfront::123456789012:distribution/EXAMPLE"
      domain_name = "example.cloudfront.net"
    }
  }
  mock_resource "aws_s3_bucket" {
    defaults = {
      arn                         = "arn:aws:s3:::uplifta-demo-example"
      bucket_regional_domain_name = "uplifta-demo-example.s3.eu-west-1.amazonaws.com"
    }
  }
}

variables {
  alert_email = "owner@example.com"
}

run "builds_the_demo" {
  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.cloudfront.cidr_ipv4 == null &&
      aws_vpc_security_group_ingress_rule.cloudfront.referenced_security_group_id == data.aws_security_group.cloudfront.id
    )
    error_message = "Only CloudFront may reach the instance."
  }

  assert {
    condition     = aws_instance.stack.instance_initiated_shutdown_behavior == "stop"
    error_message = "Turning itself off must stop the instance, not delete it."
  }

  assert {
    condition     = aws_instance.stack.metadata_options[0].http_tokens == "required"
    error_message = "The instance's credentials must need a session token (IMDSv2)."
  }

  assert {
    condition     = strcontains(aws_instance.stack.user_data, "OnBootSec=250min")
    error_message = "The instance must turn itself off 10 minutes after the keeper should have."
  }

  assert {
    condition     = aws_s3_bucket.anchors.object_lock_enabled && aws_s3_bucket_object_lock_configuration.anchors.rule[0].default_retention[0].mode == "COMPLIANCE"
    error_message = "Audit anchors must be locked in compliance mode (§5)."
  }

  assert {
    condition     = toset([for n in aws_budgets_budget.monthly.notification : n.threshold if n.threshold_type == "ABSOLUTE_VALUE"]) == toset([5, 10])
    error_message = "Alerts are due at $5 and $10."
  }

  assert {
    condition     = !aws_budgets_budget.monthly.cost_types[0].include_credit
    error_message = "Credits would hide what the demo costs."
  }

  assert {
    condition = alltrue([
      for site in aws_cloudfront_distribution.site :
      site.ordered_cache_behavior[0].path_pattern == "/api/*" &&
      site.ordered_cache_behavior[0].cache_policy_id == "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
    ])
    error_message = "What the API answers must never be cached."
  }

  assert {
    condition     = alltrue([for page in aws_s3_object.index : strcontains(page.content, "The demo is asleep")])
    error_message = "Before the demo is first woken, the apps show that it is asleep."
  }

  assert {
    condition     = !strcontains(aws_s3_object.asleep["connect"].content, "Watch the recording")
    error_message = "Without a recording there must be no link to one."
  }
}

run "lets_only_main_deploy" {
  assert {
    condition = jsondecode(aws_iam_role.deploy.assume_role_policy).Statement == [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:kenyansa@41355609/uplifta@1496728425:ref:refs/heads/main"
        }
      }
    }]
    error_message = "Only our main branch may take the role: no pull request, branch or other repository."
  }

  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
      statement.Resource != ["*"] || contains(["SignInToRegistry", "SeeInstance"], statement.Sid)
    ])
    error_message = "What the pipeline may change is named."
  }

  assert {
    condition = alltrue([
      for action in flatten(jsondecode(aws_iam_role_policy.deploy.policy).Statement[*].Action) :
      !can(regex("\\*|Delete|StartInstances|StopInstances|kms:|iam:", action))
    ])
    error_message = "The pipeline deletes nothing, starts nothing that costs money and reads no secret."
  }

  assert {
    condition     = !strcontains(aws_iam_role_policy.deploy.policy, "/secret")
    error_message = "The pipeline does not read secrets."
  }
}

run "refuses_a_repository_by_pattern" {
  command = plan

  variables {
    github_repository = "kenyansa/*"
  }

  expect_failures = [var.github_repository]
}

run "links_the_recording" {
  command = plan

  variables {
    recording_url = "https://example.com/demo"
  }

  assert {
    condition     = strcontains(aws_s3_object.asleep["connect"].content, "href=\"https://example.com/demo\"")
    error_message = "The page must link to the recording."
  }
}

run "refuses_more_than_four_hours" {
  command = plan

  variables {
    max_hours = 5
  }

  expect_failures = [var.max_hours]
}

run "refuses_a_bad_address" {
  command = plan

  variables {
    alert_email = "nobody"
  }

  expect_failures = [var.alert_email]
}
