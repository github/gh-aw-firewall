FROM scratch
WORKDIR /app
COPY server /app/server
ENV FIXTURE_ENV=image
USER 10001:10002
ENTRYPOINT ["/app/server"]
CMD ["127.0.0.1:8080"]
