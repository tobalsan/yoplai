FROM mage-eval-base:local

# Smoke task provides its own minimal agent config.
USER root
COPY environment/mage.json /eval/mage.json

# Minimal agent workspace with just an identity file.
RUN mkdir -p /eval/agents/smoke && \
    echo "You are a minimal test agent. Follow instructions exactly." > /eval/agents/smoke/IDENTITY.md

RUN chown -R agent:agent /eval
USER agent
