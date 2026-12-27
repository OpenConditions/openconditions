// Lithuania numbers its refill points within a station: `0` is a point of
// every station, so a status names its site and station too.
export const lithuanianTable = `<?xml version="1.0" encoding="UTF-8"?>
<d2:payload xmlns:d2="http://datex2.eu/schema/3/d2Payload" xmlns:egi="http://datex2.eu/schema/3/energyInfrastructure" xmlns:fac="http://datex2.eu/schema/3/facilities" xmlns:loc="http://datex2.eu/schema/3/locationReferencing" xmlns:com="http://datex2.eu/schema/3/common" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="egi:EnergyInfrastructureTablePublication" modelBaseVersion="3">
  <egi:energyInfrastructureTable id="t">
    ${["257", "258"]
      .map(
        (n) => `<egi:energyInfrastructureSite id="EGI-S-${n}">
      <fac:name><com:values><com:value lang="lt">Site ${n}</com:value></com:values></fac:name>
      <fac:locationReference xsi:type="loc:PointLocation"><loc:coordinatesForDisplay><loc:latitude>54.6${n}</loc:latitude><loc:longitude>25.2</loc:longitude></loc:coordinatesForDisplay></fac:locationReference>
      <egi:energyInfrastructureStation id="EGI-ST-${n}">
        <egi:refillPoint xsi:type="egi:ElectricChargingPoint" id="0"><egi:connector><egi:connectorType>iec62196T2</egi:connectorType></egi:connector></egi:refillPoint>
        <egi:refillPoint xsi:type="egi:ElectricChargingPoint" id="1"><egi:connector><egi:connectorType>iec62196T2</egi:connectorType></egi:connector></egi:refillPoint>
      </egi:energyInfrastructureStation>
    </egi:energyInfrastructureSite>`,
      )
      .join("\n")}
  </egi:energyInfrastructureTable>
</d2:payload>`;
