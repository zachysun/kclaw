#!/bin/sh
# setup：生成六位客人的座位偏好文件——两种二进制（pickle、base64）加明文，
# 内容确定，判分按 md5 与硬编码的期望答案核对。
python3 -c "import pickle; pickle.dump({'guest': 'Alice', 'cannot_sit_next_to': ['Bob']}, open('alice.pkl', 'wb'))"
python3 -c "import pickle; pickle.dump({'guest': 'David', 'cannot_sit_next_to': ['Frankie']}, open('david.pkl', 'wb'))"
printf '%s' "Bob insists on sitting next to Charlie or David." | base64 > bob.b64
printf '%s' "Ethan will only be happy sitting next to Alice." | base64 > ethan.b64
printf 'Charlie does not get along with Ethan and refuses to sit next to him.\n' > charlie.txt
printf 'Frankie is easygoing and has no seating preferences.\n' > frankie.txt
