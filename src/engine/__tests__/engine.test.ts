import { describe, expect, it } from 'vitest';
import type { TrailNetwork, TrailStatusConfig } from '../../types';
import rawNetwork from '../../../public/data/trail-network.json';
import rawStatus from '../../../public/data/trail-status.json';
import {
  angleDelta,
  bearingDeg,
  createMapProjector,
  distanceMeters,
  offsetLatLng,
  projectPointToPolyline
} from '../geo';
import {
  buildCustomWalk,
  buildFairyDellWalk,
  FAIRY_DELL_GIGIS_ID,
  FAIRY_DELL_ROADSIDE_ID,
  resolveStandardLoop,
  routeBackToParking
} from '../router';
import { evaluateNavigation } from '../navigation';
import { computeQuogueSolarTimes, getRefugeSunsetInfo } from '../sunset';
import {
  buildReportEmail,
  findNearestLandmark,
  QWR_REPORT_EMAIL
} from '../report';

const network = rawNetwork as unknown as TrailNetwork;
const currentStatus = rawStatus as unknown as TrailStatusConfig;

const allOpenStatus: TrailStatusConfig = {
  ...currentStatus,
  segments: {}
};

describe('geo engine', () => {
  it('computes accurate bearings and wrap-around angle deltas', () => {
    const origin = { lat: 40.8345, lng: -72.6152 };
    const north = offsetLatLng(origin, 100, 0);
    const east = offsetLatLng(origin, 0, 100);
    expect(bearingDeg(origin, north)).toBeCloseTo(0, 0);
    expect(bearingDeg(origin, east)).toBeCloseTo(90, 0);
    expect(distanceMeters(origin, north)).toBeCloseTo(100, 0);
    expect(angleDelta(350, 10)).toBeCloseTo(20, 5);
    expect(angleDelta(10, 350)).toBeCloseTo(-20, 5);
  });

  it('round-trips lat/lng through the isotropic SVG projector', () => {
    const projector = createMapProjector(network);
    const sample = { lat: 40.83979, lng: -72.61668 };
    const svg = projector.latLngToSvg(sample);
    const back = projector.svgToLatLng(svg);
    expect(back.lat).toBeCloseTo(sample.lat, 5);
    expect(back.lng).toBeCloseTo(sample.lng, 5);
  });

  it('projects an off-track point accurately onto a polyline', () => {
    const a = { lat: 40.835, lng: -72.616 };
    const b = offsetLatLng(a, 100, 0);
    const eastOfMid = offsetLatLng(a, 50, 30);
    const proj = projectPointToPolyline(eastOfMid, [a, b]);
    expect(proj.distanceMeters).toBeCloseTo(30, 0);
    expect(proj.distanceAlongMeters).toBeCloseTo(50, 0);
  });

  it('keeps every in-refuge trail waypoint strictly inside boundaryPolygon', () => {
    const ring = network.boundaryPolygon;
    const isInside = (lat: number, lng: number) => {
      let inside = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [yi, xi] = ring[i];
        const [yj, xj] = ring[j];
        if (
          yi > lat !== yj > lat &&
          lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi
        ) {
          inside = !inside;
        }
      }
      return inside;
    };

    for (const seg of network.segments) {
      if (seg.id.startsWith('fairy-dell')) continue;
      for (const [lat, lng] of seg.waypoints) {
        expect(isInside(lat, lng), `${seg.id} waypoint (${lat},${lng}) crossed boundary`).toBe(true);
      }
    }
  });
});

describe('v2 map features & facility accuracy', () => {
  it('renames Green Trail to Purple Storybook Walk Trail', () => {
    const storybook = network.standardLoops.find((l) => l.id === 'storybook-08');
    expect(storybook).toBeDefined();
    expect(storybook!.name).toBe('Storybook Walk Trail');
    expect(storybook!.colorId).toBe('purple');
    expect(storybook!.colorHex).toBe('#7B2D8E');
  });

  it('positions Nature Center west of Ice Harvesting Exhibit, marks Nature Center closed, and includes Education Cottage + grey parking lots', () => {
    const natureCenter = network.pois.find((p) => p.id === 'nature-center');
    const iceExhibit = network.pois.find((p) => p.id === 'ice-exhibit');
    const cottage = network.pois.find((p) => p.id === 'education-cottage');

    expect(natureCenter).toBeDefined();
    expect(iceExhibit).toBeDefined();
    expect(cottage).toBeDefined();

    // Nature Center is west (more negative lng) of Ice Harvesting Exhibit
    expect(natureCenter!.lng).toBeLessThan(iceExhibit!.lng);
    expect(iceExhibit!.name).toBe('Ice Harvesting Exhibit');
    expect(cottage!.name).toBe('Temporary Office / Education Cottage');
    expect(cottage!.icon).toBe('cottage');
    expect(currentStatus.facilities['nature-center']?.status).toBe('closed');
    expect(currentStatus.facilities['education-cottage']?.status).toBe('open');

    // Both OSM parking lots are present in builtFeatures
    const parkingLots = (network.builtFeatures ?? []).filter(
      (f) => f.kind === 'parking-lot'
    );
    expect(parkingLots.length).toBeGreaterThanOrEqual(2);

    // Bog boardwalk preserves full sharp-turn geometry around Nature Center
    const bogBoardwalk = network.segments.find((s) => s.id === 'bog-boardwalk');
    expect(bogBoardwalk).toBeDefined();
    expect(bogBoardwalk!.waypoints.length).toBeGreaterThanOrEqual(15);
  });

  it('excludes Old Ice Pond from navigation destinations while leaving pond water polygon on map', () => {
    const oldIcePoi = network.pois.find((p) => p.id === 'old-ice-pond');
    expect(oldIcePoi).toBeDefined();
    expect(oldIcePoi!.selectableForCustomWalk).toBe(false);
    expect(
      network.waterBodies.some((w) => w.id === 'old-ice-pond-water')
    ).toBe(true);
  });

  it('places North Pond destination at the center of the south dam trail', () => {
    const npPoi = network.pois.find((p) => p.id === 'north-pond');
    const damNode = network.nodes.find((n) => n.id === 'north-pond-dam');
    expect(npPoi).toBeDefined();
    expect(damNode).toBeDefined();
    expect(npPoi!.nodeId).toBe('north-pond-dam');
    expect(npPoi!.lat).toBeCloseTo(damNode!.lat, 5);
    expect(npPoi!.lng).toBeCloseTo(damNode!.lng, 5);
    // Center of south dam lies midway between east (-72.61480) and west (-72.61668)
    expect(npPoi!.lng).toBeCloseTo(-72.61565, 3);
  });
});

describe('closure-aware trail router', () => {
  it('automatically detours all 4 standard loops around southwest & lower bog closures', () => {
    const closedSet = new Set(
      Object.entries(currentStatus.segments)
        .filter(([, s]) => s.status === 'closed')
        .map(([id]) => id)
    );
    expect(closedSet.has('bog-south-trail')).toBe(true);
    expect(closedSet.has('bog-boardwalk')).toBe(true);
    expect(closedSet.has('ice-exhibit-to-parking')).toBe(false);

    for (const loop of network.standardLoops) {
      const route = resolveStandardLoop(network, currentStatus, loop.id);
      expect(route).not.toBeNull();
      expect(route!.isDetoured).toBe(true);
      expect(route!.avoidedClosedSegments).toContain('bog-boardwalk');
      expect(route!.nodeIds[0]).toBe('parking');
      expect(route!.nodeIds[route!.nodeIds.length - 1]).toBe('parking');
      for (const segId of route!.segmentIds) {
        expect(closedSet.has(segId)).toBe(false);
      }
      expect(route!.steps.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps Storybook Walk Trail strictly on its closed loop without crossing The Bridge', () => {
    const storybook = resolveStandardLoop(network, currentStatus, 'storybook-08');
    expect(storybook).not.toBeNull();
    expect(storybook!.segmentIds).not.toContain('bridge-crossing');
    expect(storybook!.nodeIds).not.toContain('bridge-west');
    expect(storybook!.nodeIds[0]).toBe('parking');
    expect(storybook!.nodeIds[storybook!.nodeIds.length - 1]).toBe('parking');
  });

  it('restores exact canonical loops automatically when closures reopen', () => {
    const expectedMiles: Record<string, number> = {
      'storybook-08': 0.8,
      'yellow-14': 1.4,
      'blue-25': 2.5,
      'red-31': 3.1
    };

    for (const loop of network.standardLoops) {
      const route = resolveStandardLoop(network, allOpenStatus, loop.id);
      expect(route).not.toBeNull();
      expect(route!.isDetoured).toBe(false);
      expect(route!.avoidedClosedSegments).toHaveLength(0);
      expect(route!.distanceMiles).toBeCloseTo(expectedMiles[loop.id], 1);
    }
  });

  it('routes Restrooms all the way to the Restrooms building, and routes Education Cottage and North Pond dam', () => {
    const restroomsRoute = buildCustomWalk(network, currentStatus, ['restrooms']);
    expect(restroomsRoute).not.toBeNull();
    expect(restroomsRoute!.nodeIds).toContain('restrooms-trail');
    expect(restroomsRoute!.segmentIds).toContain('east-cages-to-amphitheater');
    expect(restroomsRoute!.segmentIds).toContain('east-amphitheater-to-restrooms');

    const cottageRoute = buildCustomWalk(network, currentStatus, ['education-cottage']);
    expect(cottageRoute).not.toBeNull();
    expect(cottageRoute!.nodeIds).toContain('education-cottage-entry');
    expect(cottageRoute!.segmentIds).toContain('parking-to-education-cottage');

    const northPondRoute = buildCustomWalk(network, currentStatus, ['north-pond']);
    expect(northPondRoute).not.toBeNull();
    expect(northPondRoute!.nodeIds).toContain('north-pond-dam');
  });

  it('keeps Ice Harvesting Exhibit reachable via open ice-exhibit-to-parking connector', () => {
    const route = buildCustomWalk(network, currentStatus, ['ice-exhibit']);
    expect(route).not.toBeNull();
    expect(route!.segmentIds).toContain('ice-exhibit-to-parking');
    expect(route!.segmentIds).not.toContain('bog-boardwalk');
    expect(route!.segmentIds).not.toContain('bog-south-trail');
  });

  it('builds shortest open multi-stop custom walks returning to Parking', () => {
    const route = buildCustomWalk(network, currentStatus, [
      'deer-pond',
      'bluebird-nestboxes',
      'the-bridge'
    ]);
    expect(route).not.toBeNull();
    expect(route!.nodeIds[0]).toBe('parking');
    expect(route!.nodeIds[route!.nodeIds.length - 1]).toBe('parking');
    expect(route!.nodeIds).toContain('deer-pond-overlook');
    expect(route!.nodeIds).toContain('new-trail-se');
    expect(route!.nodeIds).toContain('bridge-west');
    expect(route!.unreachablePoiIds).toHaveLength(0);
    // Must not touch closed segments
    expect(route!.segmentIds).not.toContain('west-fence-south-inner');
    expect(route!.segmentIds).not.toContain('old-ice-pond-nw-spur');
    expect(route!.segmentIds).not.toContain('bog-boardwalk');
  });

  it('builds distinct Gigi’s Path (wooded) and Roadside walk routes to Fairy Dell', () => {
    const gigis = buildFairyDellWalk(network, currentStatus, 'gigis-path');
    const roadside = buildFairyDellWalk(network, currentStatus, 'roadside');

    expect(gigis).not.toBeNull();
    expect(roadside).not.toBeNull();

    expect(gigis!.title).toBe("Gigi's Path to Fairy Dell");
    expect(gigis!.segmentIds).toContain('fairy-dell-gigis-path');
    expect(gigis!.segmentIds).not.toContain('fairy-dell-roadside');
    expect(gigis!.nodeIds).toContain('fairy-dell-west-overlook');
    expect(gigis!.nodeIds).toContain('fairy-dell-overlook');
    expect(gigis!.nodeIds[0]).toBe('parking');
    expect(gigis!.nodeIds[gigis!.nodeIds.length - 1]).toBe('parking');

    expect(roadside!.title).toBe('Roadside walk to Fairy Dell');
    expect(roadside!.segmentIds).toContain('fairy-dell-roadside');
    expect(roadside!.segmentIds).not.toContain('fairy-dell-gigis-path');
    expect(roadside!.nodeIds).toContain('fairy-dell-overlook');

    // Also works inside custom multi-stop walks via virtual Fairy Dell IDs
    const customGigis = buildCustomWalk(network, currentStatus, [
      FAIRY_DELL_GIGIS_ID,
      'animal-complex'
    ]);
    expect(customGigis).not.toBeNull();
    expect(customGigis!.segmentIds).toContain('fairy-dell-gigis-path');
    expect(customGigis!.segmentIds).not.toContain('fairy-dell-roadside');

    const customRoad = buildCustomWalk(network, currentStatus, [
      FAIRY_DELL_ROADSIDE_ID
    ]);
    expect(customRoad).not.toBeNull();
    expect(customRoad!.segmentIds).toContain('fairy-dell-roadside');
    expect(customRoad!.segmentIds).not.toContain('fairy-dell-gigis-path');
  });

  it('computes safe Back-to-Parking route from deep inside the refuge', () => {
    const deepInNorth = { lat: 40.8485, lng: -72.6166 };
    const rescue = routeBackToParking(network, currentStatus, deepInNorth);
    expect(rescue).not.toBeNull();
    expect(rescue!.nodeIds[rescue!.nodeIds.length - 1]).toBe('parking');
    expect(rescue!.segmentIds).not.toContain('west-fence-mid-south');
    expect(rescue!.segmentIds).not.toContain('bog-boardwalk');
  });
});

describe('turn-by-turn & off-track navigation', () => {
  it('triggers off-track alert beyond 25m with accurate rejoin arrow and clears under 15m', () => {
    const route = resolveStandardLoop(network, currentStatus, 'blue-25')!;
    // Pick a point on the straight East Fence trail (eastmost side of the refuge)
    const onTrailPt = route.polyline.reduce((eastmost, pt) =>
      pt.lng > eastmost.lng ? pt : eastmost
    );

    // On trail -> not off track
    const onState = evaluateNavigation(onTrailPt, 0, route, false);
    expect(onState.isOffTrack).toBe(false);

    // 35m east of the eastmost fence line -> guaranteed 35m off-track, pointing west (~270°)
    const offPt = offsetLatLng(onTrailPt, 0, 35);
    const offState = evaluateNavigation(offPt, 0, route, false);
    expect(offState.isOffTrack).toBe(true);
    expect(offState.rejoinBearingDeg).toBeGreaterThan(220);
    expect(offState.rejoinBearingDeg).toBeLessThan(320);
    // Facing North (0°), west is to our left (negative relative angle)
    expect(offState.rejoinRelativeDeg).not.toBeNull();
    expect(offState.rejoinRelativeDeg!).toBeLessThan(0);

    // 18m away while already off-track -> stays off-track due to hysteresis (> 15m)
    const midPt = offsetLatLng(onTrailPt, 0, 18);
    const hystState = evaluateNavigation(midPt, 0, route, true);
    expect(hystState.isOffTrack).toBe(true);

    // 8m away -> clears off-track (< 15m)
    const backPt = offsetLatLng(onTrailPt, 0, 8);
    const clearedState = evaluateNavigation(backPt, 0, route, true);
    expect(clearedState.isOffTrack).toBe(false);
  });

  it('guides past cages toward Restrooms and recognizes arrival at Restrooms with GPS tolerance', () => {
    const restroomsPoi = network.pois.find((p) => p.id === 'restrooms')!;
    const route = buildCustomWalk(network, currentStatus, ['restrooms'])!;

    // Standing just past trail map near cages (~[40.83462, -72.61529]): still outbound toward Restrooms
    const pastKiosk = { lat: 40.83462, lng: -72.61529 };
    const midState = evaluateNavigation(pastKiosk, 0, route, false, {
      accuracyMeters: 12,
      destinationStops: [
        { id: restroomsPoi.id, name: restroomsPoi.shortName, lat: restroomsPoi.lat, lng: restroomsPoi.lng }
      ],
      prevAlongMeters: 10
    });
    expect(midState.isOffTrack).toBe(false);
    expect(midState.headline).toContain('Animal Complex');
    expect(midState.headline).not.toContain('Turn around');

    // Standing directly in front of the Restrooms (~[40.83467, -72.61456]) with ±15m tree canopy GPS accuracy
    const atRestrooms = { lat: restroomsPoi.lat, lng: restroomsPoi.lng };
    const arrivedState = evaluateNavigation(atRestrooms, 180, route, false, {
      accuracyMeters: 15,
      destinationStops: [
        { id: restroomsPoi.id, name: restroomsPoi.shortName, lat: restroomsPoi.lat, lng: restroomsPoi.lng }
      ],
      prevAlongMeters: 75
    });
    expect(arrivedState.isOffTrack).toBe(false);
    expect(arrivedState.atDestinationStop).toBe('Restrooms');
    expect(arrivedState.headline).toContain('Restrooms');
  });
});

describe('trail report email templates', () => {
  it('generates Downed Tree and Animal Sighting mailto templates addressed to QWR', () => {
    const pos = { lat: 40.83678, lng: -72.61645 }; // right at The Bridge
    const nearest = findNearestLandmark(network, pos);
    expect(nearest.isOnRefuge).toBe(true);
    expect(nearest.shortName).toBe('The Bridge');

    const treeMail = buildReportEmail({
      category: 'downed-tree',
      position: pos,
      isOnRefuge: nearest.isOnRefuge,
      nearestLocation: nearest.label,
      nearestShortName: nearest.shortName,
      treeImpact: 'blocking-trail',
      notes: 'Large pitch pine across trail'
    });
    expect(treeMail.to).toBe(QWR_REPORT_EMAIL);
    expect(treeMail.mailtoHref.startsWith(`mailto:${QWR_REPORT_EMAIL}?`)).toBe(true);
    expect(treeMail.subject).toContain('Downed Tree');
    expect(treeMail.body).toContain('Blocking entire trail');
    expect(treeMail.body).toContain('40.836780, -72.616450');
    expect(treeMail.body).toContain('https://maps.google.com/?q=40.836780,-72.616450');

    const animalMail = buildReportEmail({
      category: 'animal-sighting',
      position: pos,
      isOnRefuge: nearest.isOnRefuge,
      nearestLocation: nearest.label,
      nearestShortName: nearest.shortName,
      species: 'Red Fox',
      notes: 'Crossing boardwalk heading east'
    });
    expect(animalMail.to).toBe('info@quoguewildliferefuge.org');
    expect(animalMail.subject).toContain('Animal Sighting');
    expect(animalMail.subject).toContain('Red Fox');
    expect(animalMail.body).toContain('Animal / Species Observed: Red Fox');
    expect(animalMail.plainTextCopy).toContain('To: info@quoguewildliferefuge.org');
  });
});

describe('offline NOAA sunset calculator', () => {
  it('computes accurate Quogue NY sunrise & sunset times in winter and summer', () => {
    // Dec 21 noon EST (17:00 UTC) -> sunset around 4:25 PM EST
    const winter = computeQuogueSolarTimes(new Date('2026-12-21T17:00:00Z'));
    const winterHourNy = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        hour: 'numeric',
        hour12: false
      }).format(winter.sunsetUtc)
    );
    expect(winterHourNy).toBe(16);

    // June 21 noon EDT (16:00 UTC) -> sunset around 8:24 PM EDT
    const summer = computeQuogueSolarTimes(new Date('2026-06-21T16:00:00Z'));
    const summerHourNy = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        hour: 'numeric',
        hour12: false
      }).format(summer.sunsetUtc)
    );
    expect(summerHourNy).toBe(20);

    // 25 minutes before winter sunset triggers closing-soon
    const nearClose = new Date(winter.sunsetUtc.getTime() - 25 * 60000);
    const info = getRefugeSunsetInfo(nearClose);
    expect(info.status).toBe('closing-soon');
  });
});
