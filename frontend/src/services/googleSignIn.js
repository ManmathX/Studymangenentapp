import { TurboModuleRegistry } from 'react-native';
import { GOOGLE_IOS_CLIENT_ID, GOOGLE_WEB_CLIENT_ID } from '../config/env';

/**
 * Google Sign-In on Android and iOS. The native module only exists in builds made with EAS
 * or `expo run` (not Expo Go), so the library is loaded lazily and the button is hidden
 * when it is missing or no client ID is configured. The web build uses googleSignIn.web.js.
 */
const nativeModulePresent = Boolean(TurboModuleRegistry.get('RNGoogleSignin'));

export const googleSignInAvailable = nativeModulePresent && Boolean(GOOGLE_WEB_CLIENT_ID);

let configured = false;

/**
 * Google Play services codes the Android sign-in rejects with (CommonStatusCodes).
 * 10 means Google doesn't recognise this build: the SHA-1 of the key that signed the APK
 * isn't on an Android OAuth client for this package. It is not a connection problem.
 */
const DEVELOPER_ERROR = '10';
const NETWORK_ERROR = '7';

function library() {
  const google = require('@react-native-google-signin/google-signin');
  if (!configured) {
    google.GoogleSignin.configure({ webClientId: GOOGLE_WEB_CLIENT_ID, ...(GOOGLE_IOS_CLIENT_ID ? { iosClientId: GOOGLE_IOS_CLIENT_ID } : {}) });
    configured = true;
  }
  return google;
}

/** Shows Google's account picker. Resolves to an ID token, or null if the student backed out. */
export async function getGoogleIdToken() {
  if (!googleSignInAvailable) throw new Error('Google sign-in isn’t available in this version of the app.');
  const { GoogleSignin, isErrorWithCode, isSuccessResponse, statusCodes } = library();
  try {
    await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
    const response = await GoogleSignin.signIn();
    if (!isSuccessResponse(response)) return null;
    if (!response.data.idToken) throw new Error('missing id token');
    return response.data.idToken;
  } catch (error) {
    const code = isErrorWithCode(error) ? String(error.code) : null;
    if (code === statusCodes.IN_PROGRESS) return null;
    if (code === statusCodes.PLAY_SERVICES_NOT_AVAILABLE) throw new Error('Update Google Play services on this phone, then try again.');
    if (code === NETWORK_ERROR) throw new Error('Google sign-in needs the internet. Check your connection and try again.');
    // Visible with `adb logcat`, so the real cause can be read off a release build.
    console.warn('Google sign-in failed', code, error?.message);
    if (code === DEVELOPER_ERROR) throw new Error('Google sign-in isn’t set up for this version of the app yet (error 10). Install the app from the Play Store, or try again later.');
    throw new Error(`Google sign-in didn’t work${code ? ` (error ${code})` : ''}. Try again.`);
  }
}

/** Forgets the Google account on this device so the picker shows again next time. */
export async function signOutOfGoogle() {
  if (!googleSignInAvailable) return;
  try {
    await library().GoogleSignin.signOut();
  } catch {
    // Signing out of the app must not fail because Google's session couldn't be cleared.
  }
}

/** Web only (see googleSignIn.web.js); Android and iOS use getGoogleIdToken. */
export async function renderGoogleButton() {
  throw new Error('Google’s web button is only used on the web build.');
}
