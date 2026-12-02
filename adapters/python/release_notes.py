"""Write the instructions distributed with a shared localization."""

FILENAME = '使用说明-拼好汉化.txt'
SHARING_NOTICE = '本汉化成果由拼好汉化免费分享。\n切勿付费购买此资源；如已付款，请联系交易平台申请退款。'
EMBEDDED_LAUNCH = '启动原游戏程序即可游玩，汉化文字已内嵌。'
NATIVE_CREDITS = '感谢原作者与参与制作的同好，祝游玩愉快。'
ATTRIBUTION = ('本汉化使用免费开源工具拼好汉化（Pinhao）制作。'
               ' 官网：https://blandalin.github.io/pinhao/ 源码：https://github.com/BlandaLin/pinhao')


def write_instructions(output, *sections):
    body = '\n'.join(sections)
    (output / FILENAME).write_text(f'{body}\n\n{ATTRIBUTION}\n', encoding='utf-8')
