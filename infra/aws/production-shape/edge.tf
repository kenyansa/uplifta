# The way in. CloudFront serves the three apps, and passes /api to a load
# balancer inside our network, which nothing else on the internet can reach.

locals {
  # Browser features, as each app's csp.ts allows them.
  sites = {
    connect = "camera=(), geolocation=(), microphone=()"
    admin   = "camera=(), geolocation=(), microphone=()"
    field   = "camera=(self), geolocation=(self), microphone=(self)"
  }

  api_domain = "api.${var.domain}"

  # AWS's own policies, the same in every account.
  caching_optimized = "658327ea-f89d-4fab-a63d-7e88639e58f6"
  caching_disabled  = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
  # All that the viewer sent but the host, which must be the certificate's.
  send_all_but_host = "b689b0a8-53d0-40ab-baf2-68738e2966ac"
}

# --- Certificates: CloudFront wants its own in us-east-1 ---------------------------

resource "aws_acm_certificate" "sites" {
  region = "us-east-1"

  domain_name               = "connect.${var.domain}"
  subject_alternative_names = ["admin.${var.domain}", "field.${var.domain}"]
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate" "api" {
  domain_name       = local.api_domain
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

locals {
  # What each certificate wants to see in our zone, to prove that it is ours.
  certificate_proofs = {
    for option in concat(
      tolist(aws_acm_certificate.sites.domain_validation_options),
      tolist(aws_acm_certificate.api.domain_validation_options),
    ) : option.domain_name => option
  }
}

resource "aws_route53_record" "certificate" {
  for_each = toset(concat([local.api_domain], [for app in keys(local.sites) : "${app}.${var.domain}"]))

  zone_id         = var.zone_id
  name            = local.certificate_proofs[each.key].resource_record_name
  type            = local.certificate_proofs[each.key].resource_record_type
  records         = [local.certificate_proofs[each.key].resource_record_value]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "sites" {
  region = "us-east-1"

  certificate_arn         = aws_acm_certificate.sites.arn
  validation_record_fqdns = [for domain in keys(local.sites) : aws_route53_record.certificate["${domain}.${var.domain}"].fqdn]
}

resource "aws_acm_certificate_validation" "api" {
  certificate_arn         = aws_acm_certificate.api.arn
  validation_record_fqdns = [aws_route53_record.certificate[local.api_domain].fqdn]
}

# --- The load balancer, inside ------------------------------------------------------

resource "aws_security_group" "balancer" {
  name        = "uplifta-balancer"
  description = "Only CloudFront reaches the load balancer, from inside the VPC"
  vpc_id      = aws_vpc.main.id
}

# CloudFront makes this group in the VPC with its first VPC origin.
data "aws_security_group" "cloudfront" {
  name   = "CloudFront-VPCOrigins-Service-SG"
  vpc_id = aws_vpc.main.id

  depends_on = [aws_cloudfront_vpc_origin.api]
}

resource "aws_vpc_security_group_ingress_rule" "balancer" {
  security_group_id            = aws_security_group.balancer.id
  description                  = "CloudFront to the load balancer"
  referenced_security_group_id = data.aws_security_group.cloudfront.id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

resource "aws_vpc_security_group_egress_rule" "balancer" {
  security_group_id            = aws_security_group.balancer.id
  description                  = "To the gateway"
  referenced_security_group_id = aws_security_group.service["api-gateway"].id
  ip_protocol                  = "tcp"
  from_port                    = local.ports["api-gateway"]
  to_port                      = local.ports["api-gateway"]
}

resource "aws_vpc_security_group_ingress_rule" "gateway" {
  security_group_id            = aws_security_group.service["api-gateway"].id
  description                  = "The load balancer to the gateway"
  referenced_security_group_id = aws_security_group.balancer.id
  ip_protocol                  = "tcp"
  from_port                    = local.ports["api-gateway"]
  to_port                      = local.ports["api-gateway"]
}

resource "aws_lb" "api" {
  name                       = "uplifta-api"
  internal                   = true
  load_balancer_type         = "application"
  subnets                    = [for subnet in aws_subnet.services : subnet.id]
  security_groups            = [aws_security_group.balancer.id]
  drop_invalid_header_fields = true
  enable_deletion_protection = true
}

resource "aws_lb_target_group" "gateway" {
  name                 = "uplifta-gateway"
  vpc_id               = aws_vpc.main.id
  target_type          = "ip"
  protocol             = "HTTP"
  port                 = local.ports["api-gateway"]
  deregistration_delay = 60

  health_check {
    path     = "/ready"
    interval = 15
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.api.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = aws_acm_certificate_validation.api.certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.gateway.arn
  }
}

resource "aws_cloudfront_vpc_origin" "api" {
  vpc_origin_endpoint_config {
    name                   = "uplifta-api"
    arn                    = aws_lb.api.arn
    http_port              = 80
    https_port             = 443
    origin_protocol_policy = "https-only"

    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }
}

# --- The apps -------------------------------------------------------------------------

resource "aws_s3_bucket" "site" {
  for_each = local.sites

  bucket_prefix = "uplifta-${each.key}-"
}

resource "aws_s3_bucket_public_access_block" "site" {
  for_each = local.sites

  bucket                  = aws_s3_bucket.site[each.key].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_policy" "site" {
  for_each = local.sites

  bucket = aws_s3_bucket.site[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.site[each.key].arn}/*"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.site[each.key].arn } }
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.site]
}

resource "aws_cloudfront_origin_access_control" "site" {
  name                              = "uplifta-sites"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_response_headers_policy" "site" {
  for_each = local.sites

  name = "uplifta-${each.key}"

  # The content security policy is in each app's page, from its csp.ts.
  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = true
      override                   = true
    }
    content_type_options {
      override = true
    }
    content_security_policy {
      content_security_policy = "frame-ancestors 'none'"
      override                = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
  }

  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = each.value
      override = true
    }
  }
}

resource "aws_cloudfront_distribution" "site" {
  for_each = local.sites

  enabled             = true
  comment             = "Uplifta ${each.key}"
  aliases             = ["${each.key}.${var.domain}"]
  default_root_object = "index.html"
  http_version        = "http2and3"
  is_ipv6_enabled     = true

  origin {
    origin_id                = "site"
    domain_name              = aws_s3_bucket.site[each.key].bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  origin {
    origin_id   = "api"
    domain_name = local.api_domain
    vpc_origin_config {
      vpc_origin_id = aws_cloudfront_vpc_origin.api.id
    }
  }

  default_cache_behavior {
    target_origin_id           = "site"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = local.caching_optimized
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site[each.key].id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.pages.arn
    }
  }

  ordered_cache_behavior {
    path_pattern             = "/api/*"
    target_origin_id         = "api"
    viewer_protocol_policy   = "https-only"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = local.caching_disabled
    origin_request_policy_id = local.send_all_but_host
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.sites.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

# An app has one page: every address without a dot is that page.
resource "aws_cloudfront_function" "pages" {
  name    = "uplifta-pages"
  runtime = "cloudfront-js-2.0"
  code    = <<-JS
    function handler(event) {
      if (!event.request.uri.includes(".")) event.request.uri = "/index.html";
      return event.request;
    }
  JS
}

resource "aws_route53_record" "site" {
  for_each = local.sites

  zone_id = var.zone_id
  name    = "${each.key}.${var.domain}"
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.site[each.key].domain_name
    zone_id                = aws_cloudfront_distribution.site[each.key].hosted_zone_id
    evaluate_target_health = false
  }
}
