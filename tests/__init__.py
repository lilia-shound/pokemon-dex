import os

# ★ 测试里默认**关掉**远端守卫（scripts/remote_guard.py）。
#   它会真的去连 GitHub、把真实账本并进测试的临时账本 ⇒ 断言全乱、套件还会变慢。
#   默认关 = 测试不碰网络、不依赖外部状态，断言才是可复现的。
#   要测守卫本身的行为，用例自己把 DEX_GUARD 打开（见 tests/test_award_flow.py）。
os.environ.setdefault("DEX_GUARD", "off")
