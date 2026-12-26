# Our services on Fargate, each a task of its own with a collector for traces
# beside it (ADOT). They call each other by name through Service Connect, whose
# proxies encrypt what passes between them.

locals {
  # AWS Distro for OpenTelemetry.
  collector_image = "public.ecr.aws/aws-observability/aws-otel-collector:v0.52.0"

  collector_config = yamlencode({
    receivers  = { otlp = { protocols = { http = { endpoint = "127.0.0.1:4318" } } } }
    processors = { batch = {} }
    exporters  = { awsxray = { region = var.region }, debug = {} }
    service = {
      pipelines = {
        traces = { receivers = ["otlp"], processors = ["batch"], exporters = ["awsxray"] }
        # Logs reach CloudWatch from the container's output. These are the same again.
        logs = { receivers = ["otlp"], processors = ["batch"], exporters = ["debug"] }
      }
    }
  })
}

resource "aws_ecs_cluster" "main" {
  name = "uplifta"

  setting {
    name  = "containerInsights"
    value = "enhanced"
  }
}

resource "aws_cloudwatch_log_group" "service" {
  for_each = local.services

  name              = "/uplifta/${each.key}"
  retention_in_days = var.log_retention_days
  kms_key_id        = aws_kms_key.data.arn
}

resource "aws_ecs_task_definition" "service" {
  for_each = local.services

  family                   = "uplifta-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.start[each.key].arn
  task_role_arn            = aws_iam_role.run[each.key].arn

  container_definitions = jsonencode([
    {
      name      = each.key
      image     = var.image
      essential = true
      command   = ["node", "--conditions=@uplifta/source", "services/${each.key}/src/main.ts"]
      portMappings = [
        { name = each.key, containerPort = local.ports[each.key], protocol = "tcp", appProtocol = "http" },
      ]
      environment = [for name, value in local.environment[each.key] : { name = name, value = value }]
      secrets     = [for name, from in local.secrets[each.key] : { name = name, valueFrom = from }]
      healthCheck = {
        command     = ["CMD", "node", "scripts/ready.ts", tostring(local.ports[each.key])]
        interval    = 30
        timeout     = 10
        retries     = 3
        startPeriod = 120
      }
      # The image's own user. Nothing here gives it more.
      user                   = "node"
      readonlyRootFilesystem = true
      linuxParameters        = { initProcessEnabled = true }
      # Sagas under way finish before a task ends (§8.2).
      stopTimeout = 60
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.service[each.key].name
          awslogs-region        = var.region
          awslogs-stream-prefix = "service"
        }
      }
    },
    {
      name        = "collector"
      image       = local.collector_image
      essential   = false
      environment = [{ name = "AOT_CONFIG_CONTENT", value = local.collector_config }]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.service[each.key].name
          awslogs-region        = var.region
          awslogs-stream-prefix = "collector"
        }
      }
    },
  ])
}

# --- Between services ------------------------------------------------------------

resource "aws_service_discovery_http_namespace" "main" {
  name = "uplifta"
}

# Our own authority: Service Connect takes certificates of a week from it.
resource "aws_acmpca_certificate_authority" "services" {
  type       = "ROOT"
  usage_mode = "SHORT_LIVED_CERTIFICATE"

  certificate_authority_configuration {
    key_algorithm     = "EC_prime256v1"
    signing_algorithm = "SHA256WITHECDSA"
    subject {
      common_name = "Uplifta services"
    }
  }
}

resource "aws_acmpca_certificate" "services" {
  certificate_authority_arn   = aws_acmpca_certificate_authority.services.arn
  certificate_signing_request = aws_acmpca_certificate_authority.services.certificate_signing_request
  signing_algorithm           = "SHA256WITHECDSA"
  template_arn                = "arn:aws:acm-pca:::template/RootCACertificate/V1"

  validity {
    type  = "YEARS"
    value = 10
  }
}

resource "aws_acmpca_certificate_authority_certificate" "services" {
  certificate_authority_arn = aws_acmpca_certificate_authority.services.arn
  certificate               = aws_acmpca_certificate.services.certificate
  certificate_chain         = aws_acmpca_certificate.services.certificate_chain
}

resource "aws_iam_role" "certificates" {
  name = "uplifta-certificates"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "certificates" {
  role       = aws_iam_role.certificates.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSInfrastructureRolePolicyForServiceConnectTransportLayerSecurity"
}

resource "aws_ecs_service" "service" {
  for_each = local.services

  name            = each.key
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.service[each.key].arn
  launch_type     = "FARGATE"
  desired_count   = each.value.copies

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  # A release that does not get healthy is taken back.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = [for subnet in aws_subnet.services : subnet.id]
    security_groups  = [aws_security_group.service[each.key].id]
    assign_public_ip = false
  }

  service_connect_configuration {
    enabled   = true
    namespace = aws_service_discovery_http_namespace.main.arn

    # Nobody of ours calls the gateway: the load balancer does.
    dynamic "service" {
      for_each = each.key == "api-gateway" ? [] : [each.key]
      content {
        port_name = service.value
        client_alias {
          dns_name = service.value
          port     = local.ports[service.value]
        }
        tls {
          kms_key  = aws_kms_key.secrets.arn
          role_arn = aws_iam_role.certificates.arn
          issuer_cert_authority {
            aws_pca_authority_arn = aws_acmpca_certificate_authority.services.arn
          }
        }
      }
    }
  }

  dynamic "load_balancer" {
    for_each = each.key == "api-gateway" ? [each.key] : []
    content {
      target_group_arn = aws_lb_target_group.gateway.arn
      container_name   = load_balancer.value
      container_port   = local.ports[load_balancer.value]
    }
  }

  depends_on = [
    aws_acmpca_certificate_authority_certificate.services,
    aws_iam_role_policy_attachment.certificates,
    aws_lb_listener.https,
  ]
}
