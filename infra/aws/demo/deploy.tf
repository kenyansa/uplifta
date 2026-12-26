# What GitHub Actions may do here: bring a new release (PLAN 5.4). It signs in
# with a token that GitHub makes for each run, so no AWS key is kept anywhere.

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

resource "aws_iam_role" "deploy" {
  name = "uplifta-demo-deploy"
  # An update waits for the whole stack to start (scripts/aws.ts).
  max_session_duration = 7200

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
      Condition = {
        # Whole values, never a pattern: this alone keeps out pull requests,
        # other branches and other repositories.
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:${var.github_repository}:ref:refs/heads/main"
        }
      }
    }]
  })
}

# It cannot read a secret, start or stop the instance, or touch the anchors
# itself. What it sends to the instance runs there as root, though: who may push
# to main has the demo.
resource "aws_iam_role_policy" "deploy" {
  name = "uplifta-demo"
  role = aws_iam_role.deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadConfig"
        Effect   = "Allow"
        Action   = ["ssm:GetParametersByPath"]
        Resource = ["${local.parameters_arn}/config"]
      },
      {
        Sid      = "NameRelease"
        Effect   = "Allow"
        Action   = ["ssm:PutParameter"]
        Resource = ["${local.parameters_arn}/config/release"]
      },
      {
        Sid      = "SignInToRegistry"
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken"]
        Resource = ["*"]
      },
      {
        Sid    = "PushImages"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:CompleteLayerUpload",
          "ecr:DescribeImages",
          "ecr:InitiateLayerUpload",
          "ecr:PutImage",
          "ecr:UploadLayerPart",
        ]
        Resource = [aws_ecr_repository.images.arn]
      },
      # Reading is for waking the apps, which copies a page to its own name.
      {
        Sid      = "UploadApps"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject"]
        Resource = [for bucket in aws_s3_bucket.site : "${bucket.arn}/*"]
      },
      # AWS cannot limit these to an instance.
      {
        Sid      = "SeeInstance"
        Effect   = "Allow"
        Action   = ["ec2:DescribeInstances", "ssm:DescribeInstanceInformation", "ssm:GetCommandInvocation"]
        Resource = ["*"]
      },
      {
        Sid    = "UpdateStack"
        Effect = "Allow"
        Action = ["ssm:SendCommand"]
        Resource = [
          aws_instance.stack.arn,
          "arn:aws:ssm:${var.region}::document/AWS-RunShellScript",
        ]
      },
    ]
  })
}
