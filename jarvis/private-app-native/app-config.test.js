"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const createConfig = require("./app.config");

test("Expo config uses explicit platform identifiers from the build environment", () => {
  const previousAndroid = process.env.ONE_JARVIS_ANDROID_PACKAGE;
  const previousIos = process.env.ONE_JARVIS_IOS_BUNDLE_IDENTIFIER;

  process.env.ONE_JARVIS_ANDROID_PACKAGE = "com.example.onejarvis.ci";
  process.env.ONE_JARVIS_IOS_BUNDLE_IDENTIFIER = "com.example.onejarvis.ci";

  try {
    const config = createConfig({ config: {} });
    assert.equal(config.android.package, "com.example.onejarvis.ci");
    assert.equal(config.ios.bundleIdentifier, "com.example.onejarvis.ci");
    assert.equal(config.extra.oneJarvis.cloudWakeWordDetection, false);
  } finally {
    if (previousAndroid === undefined) delete process.env.ONE_JARVIS_ANDROID_PACKAGE;
    else process.env.ONE_JARVIS_ANDROID_PACKAGE = previousAndroid;

    if (previousIos === undefined) delete process.env.ONE_JARVIS_IOS_BUNDLE_IDENTIFIER;
    else process.env.ONE_JARVIS_IOS_BUNDLE_IDENTIFIER = previousIos;
  }
});

test("default platform identifiers are reserved development placeholders", () => {
  const previousAndroid = process.env.ONE_JARVIS_ANDROID_PACKAGE;
  const previousIos = process.env.ONE_JARVIS_IOS_BUNDLE_IDENTIFIER;

  delete process.env.ONE_JARVIS_ANDROID_PACKAGE;
  delete process.env.ONE_JARVIS_IOS_BUNDLE_IDENTIFIER;

  try {
    const config = createConfig({ config: {} });
    assert.equal(config.android.package, "com.example.onejarvis.dev");
    assert.equal(config.ios.bundleIdentifier, "com.example.onejarvis.dev");
  } finally {
    if (previousAndroid !== undefined) process.env.ONE_JARVIS_ANDROID_PACKAGE = previousAndroid;
    if (previousIos !== undefined) process.env.ONE_JARVIS_IOS_BUNDLE_IDENTIFIER = previousIos;
  }
});
