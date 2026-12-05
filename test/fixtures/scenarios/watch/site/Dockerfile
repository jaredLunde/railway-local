FROM busybox:1.36
COPY index.html /www/index.html
CMD ["sh", "-c", "httpd -f -p $PORT -h /www"]
