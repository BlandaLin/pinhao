"""Small shared helpers for native tests."""
from native_cleanup import retry_cleanup


def assert_release_notes(test, output, body):
    footer = ('本汉化使用免费开源工具拼好汉化（Pinhao）制作。'
              ' 官网：https://blandalin.github.io/pinhao/ 源码：https://github.com/BlandaLin/pinhao')
    actual = (output / '使用说明-拼好汉化.txt').read_text(encoding='utf-8')
    test.assertEqual(actual, f'{body}\n\n{footer}\n')


def cleanup_temporary(temporary):
    """Allow up to 0.75 seconds for Windows to release fixture file locks."""
    retry_cleanup(temporary.cleanup)
