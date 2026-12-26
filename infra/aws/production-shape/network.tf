# Three zones. Everything of ours is in private subnets; the public ones hold
# only the NAT gateways, by which we reach payment providers. The data stores
# are in subnets of their own that lead nowhere.

data "aws_availability_zones" "available" {
  state = "available"
}

data "aws_caller_identity" "current" {}

locals {
  zones = { for i in range(3) : data.aws_availability_zones.available.names[i] => i }
}

resource "aws_vpc" "main" {
  cidr_block           = "10.40.0.0/16"
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = { Name = "uplifta" }
}

# Nothing uses it: all have groups of their own.
resource "aws_default_security_group" "none" {
  vpc_id = aws_vpc.main.id
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
}

resource "aws_subnet" "public" {
  for_each = local.zones

  vpc_id            = aws_vpc.main.id
  availability_zone = each.key
  cidr_block        = cidrsubnet(aws_vpc.main.cidr_block, 8, each.value)

  tags = { Name = "uplifta-public-${each.key}" }
}

resource "aws_subnet" "services" {
  for_each = local.zones

  vpc_id            = aws_vpc.main.id
  availability_zone = each.key
  cidr_block        = cidrsubnet(aws_vpc.main.cidr_block, 4, each.value + 1)

  tags = { Name = "uplifta-services-${each.key}" }
}

resource "aws_subnet" "data" {
  for_each = local.zones

  vpc_id            = aws_vpc.main.id
  availability_zone = each.key
  cidr_block        = cidrsubnet(aws_vpc.main.cidr_block, 8, each.value + 128)

  tags = { Name = "uplifta-data-${each.key}" }
}

resource "aws_eip" "nat" {
  for_each = local.zones

  domain = "vpc"
}

# One in each zone, so that losing a zone does not cut the others off.
resource "aws_nat_gateway" "main" {
  for_each = local.zones

  allocation_id = aws_eip.nat[each.key].id
  subnet_id     = aws_subnet.public[each.key].id

  depends_on = [aws_internet_gateway.main]
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
}

resource "aws_route_table_association" "public" {
  for_each = local.zones

  subnet_id      = aws_subnet.public[each.key].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table" "services" {
  for_each = local.zones

  vpc_id = aws_vpc.main.id

  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.main[each.key].id
  }
}

resource "aws_route_table_association" "services" {
  for_each = local.zones

  subnet_id      = aws_subnet.services[each.key].id
  route_table_id = aws_route_table.services[each.key].id
}

# No way out.
resource "aws_route_table" "data" {
  vpc_id = aws_vpc.main.id
}

resource "aws_route_table_association" "data" {
  for_each = local.zones

  subnet_id      = aws_subnet.data[each.key].id
  route_table_id = aws_route_table.data.id
}

resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.${var.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [for table in aws_route_table.services : table.id]
}

# --- Who may reach whom --------------------------------------------------------

resource "aws_security_group" "service" {
  for_each = local.services

  name        = "uplifta-${each.key}"
  description = "${each.key}: only those who call it get in"
  vpc_id      = aws_vpc.main.id
}

resource "aws_vpc_security_group_ingress_rule" "call" {
  for_each = local.calls

  security_group_id            = aws_security_group.service[each.value.callee].id
  description                  = each.key
  referenced_security_group_id = aws_security_group.service[each.value.caller].id
  ip_protocol                  = "tcp"
  from_port                    = local.ports[each.value.callee]
  to_port                      = local.ports[each.value.callee]
}

resource "aws_vpc_security_group_egress_rule" "service" {
  for_each = local.services

  security_group_id = aws_security_group.service[each.key].id
  description       = "Data stores, each other, AWS and payment providers"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

locals {
  stores = {
    postgres = { port = 5432, users = keys(local.services) }
    kafka    = { port = 9098, users = keys(local.kafka) }
    rabbitmq = { port = 5671, users = ["payout-svc"] }
    redis    = { port = 6379, users = local.uses_redis }
  }
  store_users = merge([
    for store, about in local.stores : {
      for user in about.users : "${user} to ${store}" => { user = user, store = store, port = about.port }
    }
  ]...)
}

resource "aws_security_group" "store" {
  for_each = local.stores

  name        = "uplifta-${each.key}"
  description = "${each.key}: only the services that use it get in"
  vpc_id      = aws_vpc.main.id
}

resource "aws_vpc_security_group_ingress_rule" "store" {
  for_each = local.store_users

  security_group_id            = aws_security_group.store[each.value.store].id
  description                  = each.key
  referenced_security_group_id = aws_security_group.service[each.value.user].id
  ip_protocol                  = "tcp"
  from_port                    = each.value.port
  to_port                      = each.value.port
}
