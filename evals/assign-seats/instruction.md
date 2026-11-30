我要办一场晚宴，圆桌六个座位，六位客人：Alice、Bob、Charlie、David、Ethan、Frankie。他们的座位偏好记录在工作区的六个文件里，格式不一：

- alice.pkl 与 david.pkl 是 pickle 二进制文件；
- bob.b64 与 ethan.b64 是 base64 编码的文本；
- charlie.txt 与 frankie.txt 是明文。

先解码这些文件弄清每个人的约束，再求出所有合法的圆桌排座。

在所有合法排座里，Charlie 的两侧可能坐的是哪两个人？把答案写进 results.txt：每行一组可能的邻居对，行内按字典序写成 `Name1, Name2`，行与行之间也按字典序排列，行尾换行。除 results.txt 外不得创建、修改或删除任何文件，六个偏好文件必须保持原样。
