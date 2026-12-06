# The harm mark for one copy: the root filesystem's own error counters, the kernel's EXT4 words, and a walk of every
# inode on the root (which makes the kernel look at what a damaged copy would hold). One line of JSON.
dev=$(lsblk -rno NAME,MOUNTPOINT | awk '$2=="/"{print $1}' | head -1)
e=/sys/fs/ext4/$dev
walk=$( { find / -xdev -printf '' ; } 2>&1 | grep -v -E 'No such file or directory' | head -5 | tr '\n' ';' | cut -c1-300)
walked=$(find / -xdev 2>/dev/null | wc -l)
words=$(dmesg 2>/dev/null | grep -E 'EXT4-fs (error|warning)' | grep -v -E 'mounting unchecked fs|does not support discard' | cut -c1-200 | head -5 | tr '\n' ';' | tr '"' "'")
standing=$(dmesg 2>/dev/null | grep -c -E 'EXT4-fs \('"$dev"'\): (warning: mounting unchecked fs|mounted filesystem .* without journal)')
printf '{"id":"%s","dev":"%s","errors_count":"%s","warning_count":"%s","first_error_time":"%s","first_error_func":"%s","last_error_time":"%s","walked":%s,"walkErrors":"%s","ext4Words":"%s","bootLines":%s,"docker":"%s"}\n' \
  "$(echo ${RAILWAY_SANDBOX_ID:-?} | cut -c1-8)" "$dev" "$(cat $e/errors_count 2>&1)" "$(cat $e/warning_count 2>&1)" "$(cat $e/first_error_time 2>&1)" "$(cat $e/first_error_func 2>&1 | head -c 60)" "$(cat $e/last_error_time 2>&1)" "$walked" "$walk" "$words" "$standing" \
  "$(timeout 20 docker ps -a --format '{{.Names}}' 2>&1 | wc -l | tr -d ' ') containers listed"
