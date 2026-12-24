# The backend: one instance with the Compose stack, started for a demo.

data "aws_ssm_parameter" "ami" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

data "aws_iam_policy_document" "instance_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "instance" {
  name               = "uplifta-demo-instance"
  assume_role_policy = data.aws_iam_policy_document.instance_assume.json
}

resource "aws_iam_instance_profile" "instance" {
  name = "uplifta-demo-instance"
  role = aws_iam_role.instance.name
}

# A shell through Session Manager, instead of an open SSH port.
resource "aws_iam_role_policy_attachment" "session_manager" {
  role       = aws_iam_role.instance.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

data "aws_iam_policy_document" "instance" {
  statement {
    sid       = "ReadSettings"
    actions   = ["ssm:GetParametersByPath"]
    resources = ["${local.parameters_arn}/config", "${local.parameters_arn}/secret"]
  }

  statement {
    sid       = "UseKey"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:DescribeKey"]
    resources = [aws_kms_key.main.arn]
  }

  # No permission to delete, or to shorten how long an anchor is kept.
  statement {
    sid       = "KeepAnchors"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${aws_s3_bucket.anchors.arn}/*"]
  }

  statement {
    sid       = "ListAnchors"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.anchors.arn]
  }

  statement {
    sid       = "SignInToRegistry"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid       = "PullImages"
    actions   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
    resources = [aws_ecr_repository.images.arn]
  }

  statement {
    sid       = "WriteLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
    resources = ["${aws_cloudwatch_log_group.stack.arn}:*"]
  }
}

resource "aws_iam_role_policy" "instance" {
  name   = "uplifta-demo"
  role   = aws_iam_role.instance.id
  policy = data.aws_iam_policy_document.instance.json
}

resource "aws_cloudwatch_log_group" "stack" {
  name              = "/uplifta/demo/stack"
  retention_in_days = 7
}

resource "aws_instance" "stack" {
  ami                    = data.aws_ssm_parameter.ami.insecure_value
  instance_type          = var.instance_type
  subnet_id              = aws_subnet.public.id
  vpc_security_group_ids = [aws_security_group.instance.id]
  iam_instance_profile   = aws_iam_instance_profile.instance.name

  # The instance turns itself off after max_hours too (first-boot.sh). That
  # must stop it, not delete it.
  instance_initiated_shutdown_behavior = "stop"

  user_data = templatefile("${path.module}/first-boot.sh", { max_minutes = var.max_hours * 60 })

  metadata_options {
    http_tokens = "required"
    # Only the host and what shares its network can use the role: our services
    # do (audit-svc writes anchors), Postgres, Keycloak and the others do not.
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = var.disk_gb
    encrypted   = true
  }

  lifecycle {
    # A newer image or first-boot script must not replace the disk and its data.
    # To take them: terraform apply -replace=aws_instance.stack
    ignore_changes = [ami, user_data]
  }

  # Its first boot downloads Docker.
  depends_on = [aws_route_table_association.public, aws_vpc_security_group_egress_rule.out]

  tags        = { Name = "uplifta-demo" }
  volume_tags = { Name = "uplifta-demo", Project = "uplifta", Profile = "demo" }
}
