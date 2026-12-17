FROM scratch
WORKDIR /app
COPY browser /app/browser
USER 10001:10002
ENTRYPOINT ["/app/browser"]
CMD ["127.0.0.1:9223"]
