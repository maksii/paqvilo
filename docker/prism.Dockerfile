# A Paqvilo image that also runs Prism: it adds Refract, from the image its own Dockerfile builds, and the .NET runtime.
# Build:   docker build --build-arg VARIANT=slim -t paqvilo:prism-base .
#          docker build -t paqvilo-refract ../paqvilo-refract
#          docker build -t paqvilo-prism -f docker/prism.Dockerfile docker
# Guide:   docs/docker.md#prism
ARG PAQVILO_IMAGE=paqvilo:prism-base
ARG REFRACT_IMAGE=paqvilo-refract
FROM ${REFRACT_IMAGE} AS refract

FROM ${PAQVILO_IMAGE}
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core libicu76 \
  && rm -rf /var/lib/apt/lists/* \
  && ln -s /usr/share/dotnet/dotnet /usr/local/bin/dotnet
COPY --from=refract /usr/share/dotnet /usr/share/dotnet
COPY --from=refract /app /opt/refract
COPY --from=refract /upstream-host /opt/refract/host
ENV PAQVILO_REFRACT=/opt/refract
USER node
