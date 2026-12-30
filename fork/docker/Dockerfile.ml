ARG BASE_VERSION=4.0.1
FROM ghcr.io/immich-app/immich-machine-learning:v${BASE_VERSION}-cuda
COPY constants.py /usr/src/immich_ml/models/constants.py
COPY recognition.py /usr/src/immich_ml/models/ocr/recognition.py
COPY rtl.py /usr/src/immich_ml/models/ocr/rtl.py
COPY _sources.py /opt/venv/lib/python3.13/site-packages/immich_model/ocr/_sources.py
RUN rm -rf /opt/venv/lib/python3.13/site-packages/immich_model/ocr/__pycache__ /usr/src/immich_ml/models/ocr/__pycache__ /usr/src/immich_ml/models/__pycache__
