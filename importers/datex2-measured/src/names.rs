//! The element names a reader acts on, without their prefixes.

macro_rules! names {
    ($($text:literal => $name:ident),* $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        // The names are DATEX's own.
        #[allow(clippy::enum_variant_names)]
        pub enum Name {
            $($name,)*
            /// Any name no reader acts on.
            Other,
        }

        pub fn name_of(local: &str) -> Name {
            match local {
                $($text => Name::$name,)*
                _ => Name::Other,
            }
        }
    };
}

names! {
    "averageVehicleSpeed" => AverageVehicleSpeed,
    "basicData" => BasicData,
    "basicDataValue" => BasicDataValue,
    "bearing" => Bearing,
    "carriageway" => Carriageway,
    "dataError" => DataError,
    "freeFlowSpeed" => FreeFlowSpeed,
    "laneNumber" => LaneNumber,
    "latitude" => Latitude,
    "linearCoordinatesEndPoint" => LinearCoordinatesEndPoint,
    "linearCoordinatesStartPoint" => LinearCoordinatesStartPoint,
    "locationForDisplay" => LocationForDisplay,
    "longitude" => Longitude,
    "measuredValue" => MeasuredValue,
    "measurementEquipmentTypeUsed" => MeasurementEquipmentTypeUsed,
    "measurementOrCalculationPeriod" => MeasurementOrCalculationPeriod,
    "measurementSite" => MeasurementSite,
    "measurementSiteLocation" => MeasurementSiteLocation,
    "measurementSiteName" => MeasurementSiteName,
    "measurementSiteNumberOfLanes" => MeasurementSiteNumberOfLanes,
    "measurementSiteRecord" => MeasurementSiteRecord,
    "measurementSiteReference" => MeasurementSiteReference,
    "measurementSpecificCharacteristics" => MeasurementSpecificCharacteristics,
    "measurementTimeDefault" => MeasurementTimeDefault,
    "observationTime" => ObservationTime,
    "occupancy" => Occupancy,
    "payload" => Payload,
    "payloadPublication" => PayloadPublication,
    "percentage" => Percentage,
    "period" => Period,
    "physicalQuantity" => PhysicalQuantity,
    "pointByCoordinates" => PointByCoordinates,
    "pointCoordinates" => PointCoordinates,
    "posList" => PosList,
    "roadInformation" => RoadInformation,
    "roadNumber" => RoadNumber,
    "siteMeasurements" => SiteMeasurements,
    "specificLane" => SpecificLane,
    "specificMeasurementValueType" => SpecificMeasurementValueType,
    "specificVehicleCharacteristics" => SpecificVehicleCharacteristics,
    "speed" => Speed,
    "timeMeaning" => TimeMeaning,
    "timeValue" => TimeValue,
    "trafficStatus" => TrafficStatus,
    "trafficStatusValue" => TrafficStatusValue,
    "value" => Value,
    "vehicleFlow" => VehicleFlow,
    "vehicleFlowRate" => VehicleFlowRate,
    "vehicleType" => VehicleType,
}

/// A name without its prefix, if it has one.
pub fn local(name: &str) -> &str {
    name.split_once(':').map_or(name, |(_, local)| local)
}
