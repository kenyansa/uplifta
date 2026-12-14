# syntax=docker/dockerfile:1.7
# RabbitMQ with the delayed-message exchange, used for payout retries and
# status-query delays (ADR-0002, ADR-0005).
# The plugin supports RabbitMQ 4.2.x only, so the server is held at 4.2.
FROM rabbitmq:4.2.9-management-alpine

ARG DELAYED_MESSAGE_VERSION=4.2.0
ADD --checksum=sha256:f168b2c09810cde3726961d31f38e3408e6a7fbff3929908d6f962061d8e70a1 \
  https://github.com/rabbitmq/rabbitmq-delayed-message-exchange/releases/download/v${DELAYED_MESSAGE_VERSION}/rabbitmq_delayed_message_exchange-${DELAYED_MESSAGE_VERSION}.ez \
  /opt/rabbitmq/plugins/

RUN chmod 0644 /opt/rabbitmq/plugins/rabbitmq_delayed_message_exchange-${DELAYED_MESSAGE_VERSION}.ez \
  && rabbitmq-plugins enable --offline rabbitmq_delayed_message_exchange

COPY rabbitmq.conf /etc/rabbitmq/conf.d/20-uplifta.conf
