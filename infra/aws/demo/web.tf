# The three web apps, always up, and the way in to the backend. CloudFront's
# own domains come with HTTPS, so no domain has to be bought.
#
# Each app and the API share one origin: /api goes to the instance, all else to
# the app's bucket. An app has one page, index.html. It is a copy of either
# app.html (the app) or asleep.html, and the keeper changes it when the
# instance stops.

locals {
  # Browser features, as each app's csp.ts allows them.
  sites = {
    connect = "camera=(), geolocation=(), microphone=()"
    admin   = "camera=(), geolocation=(), microphone=()"
    field   = "camera=(self), geolocation=(self), microphone=(self)"
  }

  asleep_page = templatefile("${path.module}/pages/asleep.html", { recording_url = var.recording_url })

  # AWS's own policies, the same in every account.
  caching_optimized = "658327ea-f89d-4fab-a63d-7e88639e58f6"
  caching_disabled  = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
  send_all_viewer   = "216adef6-5c7f-47e4-b989-5492eafa07d3"

  all_methods = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
}

resource "aws_s3_bucket" "site" {
  for_each = local.sites

  bucket_prefix = "uplifta-demo-${each.key}-"
  # Only built files, which can be built again.
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "site" {
  for_each = local.sites

  bucket                  = aws_s3_bucket.site[each.key].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

data "aws_iam_policy_document" "site" {
  for_each = local.sites

  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.site[each.key].arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.site[each.key].arn]
    }
  }
}

resource "aws_s3_bucket_policy" "site" {
  for_each = local.sites

  bucket = aws_s3_bucket.site[each.key].id
  policy = data.aws_iam_policy_document.site[each.key].json

  depends_on = [aws_s3_bucket_public_access_block.site]
}

resource "aws_s3_object" "asleep" {
  for_each = local.sites

  bucket        = aws_s3_bucket.site[each.key].id
  key           = "asleep.html"
  content       = local.asleep_page
  content_type  = "text/html; charset=utf-8"
  cache_control = "no-cache"
}

resource "aws_s3_object" "asleep_style" {
  for_each = local.sites

  bucket        = aws_s3_bucket.site[each.key].id
  key           = "asleep.css"
  source        = "${path.module}/pages/asleep.css"
  source_hash   = filemd5("${path.module}/pages/asleep.css")
  content_type  = "text/css; charset=utf-8"
  cache_control = "no-cache"
}

resource "aws_s3_object" "asleep_logo" {
  for_each = local.sites

  bucket        = aws_s3_bucket.site[each.key].id
  key           = "asleep-logo.svg"
  source        = "${path.module}/../../../logo/uplifta-logo-full.svg"
  source_hash   = filemd5("${path.module}/../../../logo/uplifta-logo-full.svg")
  content_type  = "image/svg+xml"
  cache_control = "no-cache"
}

# The first page, until the demo is woken. After that it is not Terraform's.
resource "aws_s3_object" "index" {
  for_each = local.sites

  bucket        = aws_s3_bucket.site[each.key].id
  key           = "index.html"
  content       = local.asleep_page
  content_type  = "text/html; charset=utf-8"
  cache_control = "no-cache"

  lifecycle {
    ignore_changes = all
  }
}

resource "aws_cloudfront_origin_access_control" "site" {
  name                              = "uplifta-demo-sites"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# CloudFront reaches the instance at its private address, which stays the same
# when it stops and starts. Nothing else on the internet can reach it.
resource "aws_cloudfront_vpc_origin" "instance" {
  vpc_origin_endpoint_config {
    # A new instance needs a new origin before the old one can go.
    name                   = "uplifta-demo-${aws_instance.stack.id}"
    arn                    = aws_instance.stack.arn
    http_port              = 80
    https_port             = 443
    origin_protocol_policy = "http-only"

    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }

  lifecycle {
    create_before_destroy = true
  }

  depends_on = [aws_internet_gateway.main]
}

resource "aws_cloudfront_function" "pages" {
  name    = "uplifta-demo-pages"
  comment = "Any page of an app is its index.html"
  runtime = "cloudfront-js-2.0"
  code    = file("${path.module}/edge/pages.js")
}

resource "aws_cloudfront_function" "sign_in" {
  name    = "uplifta-demo-sign-in"
  comment = "Of Keycloak, only what staff sign in with"
  runtime = "cloudfront-js-2.0"
  code    = file("${path.module}/edge/sign-in.js")
}

# The content security policy is in each app's own page. Only frame-ancestors
# has to be a header.
resource "aws_cloudfront_response_headers_policy" "site" {
  for_each = local.sites

  name = "uplifta-demo-${each.key}"

  security_headers_config {
    content_security_policy {
      content_security_policy = "frame-ancestors 'none'"
      override                = true
    }
    content_type_options {
      override = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
    strict_transport_security {
      access_control_max_age_sec = 31536000
      override                   = true
    }
  }

  custom_headers_config {
    items {
      header   = "permissions-policy"
      value    = each.value
      override = true
    }
  }
}

resource "aws_cloudfront_distribution" "site" {
  for_each = local.sites

  comment         = "uplifta-demo ${each.key}"
  enabled         = true
  is_ipv6_enabled = true
  http_version    = "http2and3"
  # Europe and North America, the cheapest. Everyone else is served from there.
  price_class = "PriceClass_100"

  origin {
    origin_id                = "site"
    domain_name              = aws_s3_bucket.site[each.key].bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  origin {
    origin_id   = "instance"
    domain_name = aws_instance.stack.private_dns

    vpc_origin_config {
      vpc_origin_id = aws_cloudfront_vpc_origin.instance.id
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

  # Never cached, and with the gateway's own headers.
  ordered_cache_behavior {
    path_pattern             = "/api/*"
    target_origin_id         = "instance"
    viewer_protocol_policy   = "https-only"
    allowed_methods          = local.all_methods
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = local.caching_disabled
    origin_request_policy_id = local.send_all_viewer
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}

# Keycloak has a domain of its own: a hole in one of its pages must not reach
# a token that Admin holds.
resource "aws_cloudfront_distribution" "auth" {
  comment         = "uplifta-demo sign-in"
  enabled         = true
  is_ipv6_enabled = true
  http_version    = "http2and3"
  price_class     = "PriceClass_100"

  origin {
    origin_id   = "instance"
    domain_name = aws_instance.stack.private_dns

    vpc_origin_config {
      vpc_origin_id = aws_cloudfront_vpc_origin.instance.id
    }
  }

  default_cache_behavior {
    target_origin_id         = "instance"
    viewer_protocol_policy   = "https-only"
    allowed_methods          = local.all_methods
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = local.caching_disabled
    origin_request_policy_id = local.send_all_viewer

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.sign_in.arn
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}
