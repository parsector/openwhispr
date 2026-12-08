// Expo 58 owns scene startup. These retain the old plugin's window/link
// obligations at the SDK entry point instead of registering it a second time.
import fs from 'node:fs';
import path from 'node:path';

const expoRoot = path.dirname(require.resolve('expo/package.json'));
const scene = fs.readFileSync(path.join(expoRoot, 'ios/Expo/ExpoAppSceneDelegate.swift'), 'utf8');
const config = require('../../../app.base.json').expo;

describe('Expo 58 scene lifecycle', () => {
  it('creates one scene window and starts React Native once', () => {
    expect(scene.match(/let window = UIWindow\(windowScene: windowScene\)/g)).toHaveLength(1);
    expect(scene.match(/factory\.startReactNative\(/g)).toHaveLength(1);
    expect(scene).toContain('provider.window = window');
  });

  it('keeps AppDelegate and its native subscribers as event recipients', () => {
    expect(scene).toContain('UIApplication.shared.delegate as? ExpoAppDelegate');
    expect(scene).toContain('forwarder.didBecomeActive()');
    expect(scene).toContain('forwarder.didEnterBackground()');
    expect(scene).toContain('forwarder.open(url:');
  });

  it('carries cold-start URLs and activities into React Native launch options', () => {
    expect(scene).toContain('launchOptions: Self.launchOptions(');
    expect(scene).toContain('url: connectionOptions.urlContexts.first?.url');
    expect(scene).toContain('userActivity: browsingWebActivity');
  });

  it('forwards warm URL and universal-link events through the scene entry point', () => {
    expect(scene).toContain('openURLContexts URLContexts: Set<UIOpenURLContext>');
    expect(scene).toContain('scene:openURLContexts:');
    expect(scene).toContain('forwarder.continue(userActivity)');
    expect(scene).toContain('scene:continueUserActivity:');
  });

  it('does not install the replaced scene plugin or an attribution callback adapter', () => {
    const plugins = config.plugins.map((entry: string | [string, unknown]) =>
      Array.isArray(entry) ? entry[0] : entry,
    );
    expect(
      plugins.some((name: string) =>
        /scene-lifecycle|app-delegate-links|appsflyer|tracking-transparency/.test(name),
      ),
    ).toBe(false);
    expect(Number(require('expo/package.json').version.split('.')[0])).toBe(58);
  });
});
