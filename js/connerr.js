// Turn low-level connection errors into plain-language explanations with concrete fixes.
// Pure (no DOM), unit tested.

/**
 * @param err   the thrown error (DOMException or Error)
 * @param stage which step failed: 'browser' | 'choose' | 'connect' | 'services' | 'notify' | 'init' | 'other'
 * @param kind  transport kind: 'ble' | 'serial' | 'sim' | 'replay'
 * @returns {{ title: string, steps: string[], raw: string }}
 */
export function explainConnectError(err, stage = 'other', kind = 'ble') {
  const name = err?.name ?? 'Error';
  const msg = String(err?.message ?? err ?? '');
  const raw = `${name}: ${msg}`.trim();

  if (name === 'NotFoundError' && /cancel/i.test(msg)) {
    return {
      title: 'No adapter was chosen.',
      steps: ['If the Veepeak wasn\'t in the list: make sure it\'s plugged in with the ignition ON (its light should be on), then tick "Show all devices" and try again.'],
      raw,
    };
  }
  if (name === 'NotFoundError' || /no devices found|Bluetooth adapter not available/i.test(msg)) {
    return {
      title: 'The phone\'s Bluetooth isn\'t available.',
      steps: ['Turn Bluetooth ON (and Location, on older Android).', 'Give Chrome the "Nearby devices" permission: Android Settings → Apps → Chrome → Permissions.'],
      raw,
    };
  }
  // After the NotFoundError checks: "Bluetooth adapter not available" means Bluetooth is off, not an unsupported browser.
  if (stage === 'browser' || /bluetooth.*not (available|supported)|reading 'requestDevice'|navigator\.bluetooth/i.test(msg)) {
    return {
      title: 'This browser can\'t use Bluetooth.',
      steps: [
        'On Android: open the page in Google Chrome (not Samsung Internet or Firefox).',
        'On a laptop: use Chrome or Edge.',
        'On iPhone/iPad: Safari and Chrome can\'t use Bluetooth from a web page. The "Bluefy" browser app supports it and may work, or use an Android phone or laptop.',
      ],
      raw,
    };
  }
  if (name === 'SecurityError' || name === 'NotAllowedError') {
    return {
      title: 'Chrome blocked Bluetooth for this page.',
      steps: ['Open the app at https://aim-rob.github.io/car-scan/ (not a saved copy or plain http).', 'Allow Chrome the "Nearby devices" (Bluetooth) permission in Android settings, then reload.'],
      raw,
    };
  }
  if (kind === 'ble' && (stage === 'connect' || stage === 'services' || stage === 'notify' || name === 'NetworkError' || /GATT|disconnected|Connection failed/i.test(msg))) {
    return {
      title: stage === 'connect' ? 'The phone found the adapter but couldn\'t connect to it.' : 'The Bluetooth link dropped while setting up the adapter.',
      steps: [
        'Remove ("Forget"/"Unpair") the Veepeak in your phone\'s Bluetooth settings. The app connects to it directly; if Android has paired it, Android holds the connection and the app can\'t.',
        'Close any other OBD app (Veepeak, Car Scanner, Torque, OBD Fusion…). The adapter only talks to one app at a time.',
        'Unplug the adapter for 10 s, plug it back in with the ignition ON, then Connect again.',
        'Still failing: turn the phone\'s Bluetooth off and on, then try again.',
      ],
      raw,
    };
  }
  if (stage === 'init' || /Timeout waiting for reply/i.test(msg)) {
    return {
      title: kind === 'ble' ? 'Connected over Bluetooth, but the adapter didn\'t answer.' : 'The adapter didn\'t answer.',
      steps: kind === 'ble'
        ? ['Make sure the ignition is ON (some adapters sleep when it\'s off).', 'Unplug the adapter for 10 s, plug it back in, then Connect again.', 'If it keeps happening, open the Traffic log tab and use Download debug bundle so the exact exchange can be checked.']
        : ['Try another baud rate (38400, then 115200).', 'Adapters locked to their own app (OBDeleven, Carly…) can\'t be used.'],
      raw,
    };
  }
  return { title: 'Couldn\'t connect to the adapter.', steps: ['Unplug the adapter for 10 s, plug it back in with the ignition ON, and try again.', 'If it keeps happening, use Download debug bundle on the Traffic log tab and send it over.'], raw };
}
