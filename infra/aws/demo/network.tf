# One public subnet. A private one would need a NAT gateway to reach PayPal and
# the rails' sandboxes, and that bills by the hour.

data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_vpc" "main" {
  cidr_block           = "10.20.0.0/24"
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = { Name = "uplifta-demo" }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = { Name = "uplifta-demo" }
}

resource "aws_subnet" "public" {
  vpc_id            = aws_vpc.main.id
  cidr_block        = "10.20.0.0/26"
  availability_zone = data.aws_availability_zones.available.names[0]

  # Set here and not on the instance: there, a stopped instance looks as if it
  # had been changed, and Terraform would replace it and its data.
  map_public_ip_on_launch = true

  tags = { Name = "uplifta-demo-public" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }

  tags = { Name = "uplifta-demo-public" }
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

resource "aws_security_group" "instance" {
  name        = "uplifta-demo-instance"
  description = "Only CloudFront reaches the demo, from inside the VPC"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "uplifta-demo-instance" }
}

# CloudFront makes this group in the VPC with its first VPC origin.
data "aws_security_group" "cloudfront" {
  name   = "CloudFront-VPCOrigins-Service-SG"
  vpc_id = aws_vpc.main.id

  depends_on = [aws_cloudfront_vpc_origin.instance]
}

# The only way in. No SSH: `aws ssm start-session` gives a shell and is logged.
resource "aws_vpc_security_group_ingress_rule" "cloudfront" {
  security_group_id            = aws_security_group.instance.id
  description                  = "CloudFront to Caddy"
  referenced_security_group_id = data.aws_security_group.cloudfront.id
  ip_protocol                  = "tcp"
  from_port                    = 80
  to_port                      = 80
}

resource "aws_vpc_security_group_egress_rule" "out" {
  security_group_id = aws_security_group.instance.id
  description       = "Sandboxes, images and AWS itself"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}
