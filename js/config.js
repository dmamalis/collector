// App configuration. Everything here is public (it ships to every browser).
export const CONFIG = {
  // Supabase project (Settings → API). Leave empty to run in demo mode, where
  // reports are only stored in this browser.
  supabaseUrl: 'https://olqibyexrigbekjmeytq.supabase.co',
  supabaseAnonKey: 'sb_publishable_m-UP2ssuiQ-g9OyScOjTMg_rdI3UgzW', // publishable/anon key — never the secret/service_role key
  photoBucket: 'photos',

  // Road routing. The public OSRM demo server is fine for testing; for production
  // use your own instance or a hosted provider (see README).
  osrmUrl: 'https://router.project-osrm.org',

  // Map view used before the device location is known.
  defaultCenter: { lat: 48.2082, lng: 16.3738 },
  defaultZoom: 13,

  // Default truck start/end. Operators can change these on the Route page
  // (the change is remembered on their device). null = not set.
  depot: null,          // e.g. { lat: 48.21, lng: 16.37, name: 'Municipal depot' }
  dropOff: null,        // e.g. recycling facility; null = return to depot

  // "End of day": reports made after this time go to the next day's route.
  dayCutoff: '20:00',
  minutesPerStop: 5,

  categories: [
    'Refrigerator / freezer',
    'Washing machine',
    'Dryer',
    'Dishwasher',
    'Oven / stove',
    'Air conditioner',
    'TV / monitor',
    'Water heater',
    'Microwave',
    'Small appliance',
    'Other',
  ],
};
