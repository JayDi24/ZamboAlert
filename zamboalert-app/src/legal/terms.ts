// Terms and Conditions + Privacy Policy shown once before sign-in.
// Raise TERMS_VERSION when the text changes in a way users must agree to
// again: every phone that agreed to an older version sees the screen again.

export const TERMS_VERSION = 1;
export const TERMS_EFFECTIVE_DATE = '11 December 2026';

export type TermsSection = { title: string; body: string[] };

export const TERMS_SECTIONS: TermsSection[] = [
  {
    title: 'About ZamboAlert',
    body: [
      'ZamboAlert is a barangay emergency communication tool for Zamboanga City, run for Barangay Tumaga. It helps citizens ask for help and helps rescuers and barangay officials respond.',
      'It works over the internet, over LoRa signal pods, and over Bluetooth when there is no signal.',
      'ZamboAlert does not replace emergency hotlines such as 911 or official instructions from the barangay. During power or network outages, messages may arrive late or not at all. Delivery is not guaranteed.',
    ],
  },
  {
    title: 'Your account',
    body: [
      'Give true information when you sign up. Keep your password private and do not share your account.',
      'Rescuer accounts need a valid ID photo and approval from the barangay before they can be used.',
      'The barangay may suspend accounts that are misused.',
    ],
  },
  {
    title: 'Using SOS responsibly',
    body: [
      'Send an SOS only in a real emergency.',
      'False or prank SOS alerts may be reported to barangay officials, and the account may be suspended.',
    ],
  },
  {
    title: 'Location data',
    body: [
      "When a citizen sends an SOS, the phone's GPS location is sent with it and shown to barangay officials and approved rescuers.",
      "While a rescuer is signed in, the rescuer's location is shared with the barangay.",
      "When online, the rescuer map sends the rescuer's and the citizen's coordinates to the public OSRM routing service (router.project-osrm.org) to draw a road route. Map tiles load from OpenStreetMap.",
    ],
  },
  {
    title: 'Bluetooth and offline mode',
    body: [
      'An offline SOS is broadcast over Bluetooth. Nearby ZamboAlert devices and pods can read it.',
    ],
  },
  {
    title: 'Photos',
    body: [
      'SOS photos, profile photos and rescuer ID photos are stored on the ZamboAlert server.',
      'They are shown only to barangay officials and approved rescuers. Rescuer ID photos are shown to barangay officials only.',
    ],
  },
  {
    title: 'Rescuer responsibilities',
    body: [
      'Rescuers must follow barangay dispatch and safety protocol.',
      'Keep victim information confidential, and use the app only for response work.',
    ],
  },
  {
    title: 'How we keep and protect your data',
    body: [
      'Your data is stored on the ZamboAlert server and on this phone.',
      'It is used only for disaster response and is handled under the Data Privacy Act of 2012 (Republic Act No. 10173).',
    ],
  },
  {
    title: 'Your rights',
    body: [
      'You may ask the barangay to let you see, correct or delete your data.',
      'Contact the Barangay Tumaga office for these requests.',
    ],
  },
  {
    title: 'Changes to these terms',
    body: [
      'When these terms change, the new version is shown again before you sign in.',
    ],
  },
];
