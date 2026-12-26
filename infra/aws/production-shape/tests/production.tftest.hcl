# `terraform test`: AWS is made up, so no account is needed and nothing is built.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["eu-west-1a", "eu-west-1b", "eu-west-1c"] }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_resource "aws_cognito_user_pool" {
    defaults = {
      id       = "eu-west-1_Example12"
      endpoint = "cognito-idp.eu-west-1.amazonaws.com/eu-west-1_Example12"
    }
  }
  mock_resource "aws_db_instance" {
    defaults = {
      master_user_secret = [{
        secret_arn    = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rds-example-AbCdEf"
        kms_key_id    = "example"
        secret_status = "active"
      }]
    }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/uplifta" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-west-1:123456789012:key/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_msk_serverless_cluster" {
    defaults = {
      arn                        = "arn:aws:kafka:eu-west-1:123456789012:cluster/uplifta/11111111-2222-3333-4444-555555555555-s1"
      bootstrap_brokers_sasl_iam = "boot-example.c1.kafka-serverless.eu-west-1.amazonaws.com:9098"
    }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:uplifta/example-AbCdEf" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = {
      arn                         = "arn:aws:s3:::uplifta-example"
      bucket_regional_domain_name = "uplifta-example.s3.eu-west-1.amazonaws.com"
    }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      arn         = "arn:aws:cloudfront::123456789012:distribution/EXAMPLE"
      domain_name = "example.cloudfront.net"
    }
  }
  mock_resource "aws_cloudfront_function" {
    defaults = { arn = "arn:aws:cloudfront::123456789012:function/uplifta-pages" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/app/uplifta-api/0123456789abcdef" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup/uplifta-gateway/0123456789abcdef" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:listener/app/uplifta-api/0123456789abcdef/0123456789abcdef" }
  }
  mock_resource "aws_acmpca_certificate_authority" {
    defaults = {
      arn                         = "arn:aws:acm-pca:eu-west-1:123456789012:certificate-authority/00000000-0000-0000-0000-000000000000"
      certificate_signing_request = "example"
    }
  }
  mock_resource "aws_acmpca_certificate" {
    defaults = { arn = "arn:aws:acm-pca:eu-west-1:123456789012:certificate-authority/0/certificate/0" }
  }
  mock_resource "aws_service_discovery_http_namespace" {
    defaults = { arn = "arn:aws:servicediscovery:eu-west-1:123456789012:namespace/ns-example" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:eu-west-1:123456789012:task-definition/uplifta:1" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000" }
  }
}

# Which names a certificate asks for is known only to AWS.
override_resource {
  target = aws_acm_certificate.sites
  values = {
    arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
    domain_validation_options = [
      { domain_name = "connect.uplifta.example", resource_record_name = "_c.uplifta.example", resource_record_type = "CNAME", resource_record_value = "_c.acm.example" },
      { domain_name = "admin.uplifta.example", resource_record_name = "_a.uplifta.example", resource_record_type = "CNAME", resource_record_value = "_a.acm.example" },
      { domain_name = "field.uplifta.example", resource_record_name = "_f.uplifta.example", resource_record_type = "CNAME", resource_record_value = "_f.acm.example" },
    ]
  }
}
override_resource {
  target = aws_acm_certificate.api
  values = {
    arn = "arn:aws:acm:eu-west-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
    domain_validation_options = [
      { domain_name = "api.uplifta.example", resource_record_name = "_i.uplifta.example", resource_record_type = "CNAME", resource_record_value = "_i.acm.example" },
    ]
  }
}

variables {
  domain                  = "uplifta.example"
  zone_id                 = "Z0123456789EXAMPLE"
  image                   = "123456789012.dkr.ecr.eu-west-1.amazonaws.com/uplifta@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  service_public_keys     = "ledger-svc:example"
  rabbitmq_first_password = "only-for-this-made-up-test"
  help_number             = "0800 000 000"
  ussd_code               = "*384*0000#"
}

run "builds_it" {
  assert {
    condition     = length(aws_ecs_service.service) == 13
    error_message = "Every service runs."
  }

  assert {
    condition = alltrue([
      for service in aws_ecs_service.service :
      !service.network_configuration[0].assign_public_ip &&
      toset(service.network_configuration[0].subnets) == toset([for subnet in aws_subnet.services : subnet.id])
    ])
    error_message = "No service may have a public address."
  }

  assert {
    condition = alltrue(concat(
      [for rule in aws_vpc_security_group_ingress_rule.call : rule.cidr_ipv4 == null],
      [for rule in aws_vpc_security_group_ingress_rule.store : rule.cidr_ipv4 == null],
      [aws_lb.api.internal, !aws_db_instance.main.publicly_accessible, !aws_mq_broker.work.publicly_accessible],
      [aws_vpc_security_group_ingress_rule.balancer.cidr_ipv4 == null],
    ))
    error_message = "Nothing but CloudFront is reached from the internet, and each port is opened to named callers."
  }

  assert {
    condition = alltrue([
      for name, service in aws_ecs_service.service : name == "api-gateway" ||
      length(service.service_connect_configuration[0].service[0].tls) == 1
    ])
    error_message = "What passes between services must be encrypted."
  }

  assert {
    condition = (
      aws_db_instance.main.storage_encrypted && aws_db_instance.main.manage_master_user_password &&
      one([for p in aws_db_parameter_group.main.parameter : p.value if p.name == "rds.force_ssl"]) == "1" &&
      aws_elasticache_replication_group.main.transit_encryption_mode == "required" &&
      aws_msk_serverless_cluster.events.client_authentication[0].sasl[0].iam[0].enabled
    )
    error_message = "Data stores ask for TLS and a sign-in."
  }

  assert {
    condition = (
      aws_cognito_user_pool.staff.mfa_configuration == "ON" &&
      aws_cognito_user_pool.staff.admin_create_user_config[0].allow_admin_create_user_only &&
      alltrue([for client in aws_cognito_user_pool_client.app : tolist(client.write_attributes) == tolist(["email"])])
    )
    error_message = "Staff need a second factor, and cannot widen where they may work."
  }

  assert {
    condition     = aws_s3_bucket_object_lock_configuration.anchors.rule[0].default_retention[0].mode == "COMPLIANCE"
    error_message = "Nobody may delete an audit anchor."
  }
}

# In Kafka: by the table, topic by topic (ADR-0016).
run "gives_kafka_rights_by_the_table" {
  assert {
    condition = jsondecode(aws_iam_role_policy.run["ledger-svc"].policy).Statement == [
      { Effect = "Allow", Action = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"], Resource = ["*"] },
      {
        Effect   = "Allow"
        Action   = ["kafka-cluster:Connect", "kafka-cluster:WriteDataIdempotently"]
        Resource = ["arn:aws:kafka:eu-west-1:123456789012:cluster/uplifta/11111111-2222-3333-4444-555555555555-s1"]
      },
      {
        Effect = "Allow"
        Action = ["kafka-cluster:DescribeTopic", "kafka-cluster:WriteData"]
        Resource = [
          for topic in ["ledger.entries", "allocation.events", "audit.events", "dlq.ledger-svc"] :
          "arn:aws:kafka:eu-west-1:123456789012:topic/uplifta/11111111-2222-3333-4444-555555555555-s1/${topic}"
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["kafka-cluster:DescribeTopic", "kafka-cluster:ReadData"]
        Resource = ["arn:aws:kafka:eu-west-1:123456789012:topic/uplifta/11111111-2222-3333-4444-555555555555-s1/donation.events"]
      },
      {
        Effect   = "Allow"
        Action   = ["kafka-cluster:DescribeGroup", "kafka-cluster:AlterGroup"]
        Resource = ["arn:aws:kafka:eu-west-1:123456789012:group/uplifta/11111111-2222-3333-4444-555555555555-s1/ledger-svc*"]
      },
    ]
    error_message = "ledger-svc writes its own topics, reads gifts, and does nothing else in Kafka."
  }

  assert {
    condition     = !strcontains(aws_iam_role_policy.run["api-gateway"].policy, "kafka-cluster")
    error_message = "The gateway has no business in Kafka."
  }

  assert {
    condition = alltrue([
      for policy in aws_iam_role_policy.run :
      !can(regex("kafka-cluster:(\\*|CreateTopic|DeleteTopic|AlterTopic|AlterCluster)", policy.policy))
    ])
    error_message = "No service may create, change or delete a topic."
  }

  assert {
    condition = [
      for name, policy in aws_iam_role_policy.run : name if strcontains(policy.policy, "kms:")
    ] == ["vault-svc"]
    error_message = "Only vault-svc may use the keys of personal data."
  }
}

run "refuses_an_image_by_tag" {
  command = plan
  variables {
    image = "uplifta/app:latest"
  }
  expect_failures = [var.image]
}
