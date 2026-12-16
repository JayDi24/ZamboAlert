# Phone notifications: setup and testing

How to turn on notifications for the ZamboAlert app, build it, and test it on a phone.

## What works without Firebase

| | Without Firebase | With Firebase |
| --- | --- | --- |
| App open on the screen | Yes | Yes |
| App in the background | Only while Android keeps the app running | Yes |
| App closed | No | Yes |
| Calling for backup and the Backup Calls tab | Yes | Yes |

The app builds and runs without Firebase. You can add Firebase later, but you must then build and install the app again.

## 1. Deploy the backend first

1. Deploy the backend with the new routes (`/api/push-token` and `/api/backup-calls`).
2. Check `API_BASE_URL` in `zamboalert-app/src/config.ts`. It must point to that backend.
3. Open `<API_BASE_URL>/api/backup-calls` in a browser. "Sign in required" or a similar message means the new backend is running. "Cannot GET" means it is still the old one.
4. Build the web dashboard again too, so it has the Backup Calls tab and the disaster type.

Build the app only after this.

## 2. Set up Firebase

1. Open the [Firebase console](https://console.firebase.google.com) and create a project. Google Analytics is not needed.
2. On the project overview page, click the Android icon (or **Add app**).
3. Enter the package name `com.zamboalert.citizen` exactly, then click **Register app**.
4. Click **Download google-services.json** and put the file in `zamboalert-app/`. Git ignores this file, so each computer that builds the app needs its own copy. Skip the other steps Firebase shows (Gradle changes); Expo does them.
5. In Firebase, open **Project settings > Service accounts**, click **Generate new private key**, then **Generate key**. This downloads a second JSON file, the service account key.
6. Keep that key **outside the project folder**. It is a secret: never commit it, send it in a chat, or share it. If it leaks, delete it in the Google Cloud console and make a new one.
7. Upload the key to the Expo project. You need an Expo account with access to that project.

   ```sh
   cd zamboalert-app
   npx eas-cli@latest login
   npx eas-cli@latest credentials
   ```

   Choose **Android > production > Google Service Account > Manage your Google Service Account Key for Push Notifications (FCM V1) > Set up a Google Service Account Key for Push Notifications (FCM V1) > Upload a new service account key**, then give the path to the key file.

The two files do different jobs: `google-services.json` goes into the app, and the service account key lets Expo send messages to it.

## 3. Build the app

Choose one way. Run the commands inside `zamboalert-app/`, not in the main folder, which has another `eas.json`.

### Cloud build (EAS)

1. The cloud does not get the git-ignored `google-services.json`, so upload it once:

   ```sh
   npx eas-cli@latest env:set --name GOOGLE_SERVICES_JSON --type file --value ./google-services.json --environment preview --visibility secret
   ```

   The `preview` profile in `eas.json` does not name an environment. EAS then uses `preview`, because the profile is not a store build or a development client.
2. Build:

   ```sh
   npx eas-cli@latest build --platform android --profile preview
   ```

   If it asks to create an Android keystore, answer yes. The result is an APK, because the profile has `"distribution": "internal"`.
3. Open the link on the phone and install the APK.

### Local build

You need the Android SDK and a phone connected by USB with USB debugging on.

```sh
npx expo prebuild --platform android
npm run android
```

Do not add `--clean`: it deletes the `android/` folder and makes it again. Run `prebuild` again after adding `google-services.json` or changing `app.json`.

### Changing between cloud and local builds

Cloud and local builds are signed with different keys, so Android will not install one over the other. Uninstall the old app first. **This erases its saved data, including logs that were not sent yet.** Let the rescuer's logs send before you uninstall.

## 4. Test on real phones

Use one citizen phone, two rescuer phones with approved accounts, and the web dashboard.

**Setup**

- [ ] Sign in and finish the Bluetooth and Location setup: the phone asks once to allow notifications (Android 13 or newer).
- [ ] Open Settings in the app: the Notifications row says "On". If you refused, it has a "Turn on" button.

**Broadcasts** (send one with a disaster type, for example Earthquake)

- [ ] App open: one "EARTHQUAKE ALERT" notification, and the message also pops up in the app.
- [ ] App in the background: one "EARTHQUAKE ALERT" notification.
- [ ] App closed (swiped away): the same notification. This needs Firebase.

**Citizen SOS**

- [ ] Assign a rescuer: the citizen gets "Help is coming".
- [ ] The rescuer marks arrived: the citizen gets "Your rescuer has arrived".
- [ ] Recall (on a new SOS with a rescuer assigned, send that rescuer to a backup call from the Backup Calls tab): the citizen gets "Looking for another rescuer".

**Tapping a notification**

- [ ] Rescue update: opens the Status tab.
- [ ] Backup call: opens the rescuer Map tab.
- [ ] Broadcast: opens the app.

**Backup calls** (rescuer A calls, rescuer B answers)

- [ ] A sends a call: A sees "SENT"; B gets a card and "Backup needed"; the dashboard shows the call.
- [ ] A sends a call with no internet: A sees "NOT SENT YET". Turn the internet on: it is sent within about 15 seconds, and only once.
- [ ] A ends the call: the card disappears from B's phone and the call leaves the dashboard.
- [ ] B taps "I'M COMING": A sees "1 of 1 coming" (if A asked for one rescuer).
- [ ] B's Map tab opens with a walking route to A.
- [ ] B taps "I've arrived": A and the dashboard show B as arrived.
- [ ] The dashboard closes the call: it disappears from both phones.
- [ ] The dashboard sends B to a call: B gets "You were sent as backup" and the card with the route.
- [ ] B has the app open when a new call arrives: the phone vibrates once for it, not again every few seconds.

**Screen**

- [ ] Type a note in the backup form: the keyboard does not cover the note field.
- [ ] Set the phone's text size to the largest: text and buttons in the backup form and card can still be read and tapped.

## Limits

- Officials write the disaster alerts. The app does not detect earthquakes, floods or other disasters.
- Notifications need internet.
- A backup call needs internet. Without it, the call waits on the phone and is tried again for up to 12 hours. It does not go over LoRa or Bluetooth.
- Battery savers on some phones can delay notifications or stop them. If that happens, allow ZamboAlert to run in the background in the phone's battery settings.
- A phone that is force-stopped from the Android settings gets nothing until the app is opened again.

## Official guides

- [Expo: FCM V1 credentials](https://docs.expo.dev/push-notifications/fcm-credentials/)
- [Expo: environment variables](https://docs.expo.dev/eas/environment-variables/)
- [Expo: building an APK](https://docs.expo.dev/build-reference/apk/)
- [Firebase: add Firebase to an Android app](https://firebase.google.com/docs/android/setup)
