FROM python:3.11-slim

WORKDIR /opt/agent-core

COPY server.py /opt/agent-core/server.py

RUN useradd -ms /bin/bash agent \
  && mkdir -p /home/agent/workspaces /home/agent/uploads /home/agent/downloads /home/agent/.runtime \
  && chown -R agent:agent /home/agent /opt/agent-core

USER agent

ENV USER_RUNTIME_PORT=7070
ENV USER_RUNTIME_ROOT=/home/agent

EXPOSE 7070

HEALTHCHECK --interval=10s --timeout=2s --start-period=3s --retries=3 \
  CMD python -c "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.getenv('USER_RUNTIME_PORT', '7070') + '/health', timeout=1)"

CMD ["python", "/opt/agent-core/server.py"]
