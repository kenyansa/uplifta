# Our own images, pushed by `npm run aws:deploy`. Two of ours are kept, to go
# back by one; each layer they share is stored once.

resource "aws_ecr_repository" "images" {
  name                 = "uplifta-demo"
  image_tag_mutability = "IMMUTABLE"
  # Every image can be built again.
  force_delete = true
}

resource "aws_ecr_lifecycle_policy" "images" {
  repository = aws_ecr_repository.images.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Two releases"
        selection = {
          tagStatus     = "tagged"
          tagPrefixList = ["app-"]
          countType     = "imageCountMoreThan"
          countNumber   = 2
        }
        action = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "What no tag names"
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countUnit   = "days"
          countNumber = 1
        }
        action = { type = "expire" }
      },
    ]
  })
}
