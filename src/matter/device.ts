import { CommonLocationTag, Endpoint, EndpointNumber, PowerSourceTag, ServerNode } from "@matter/main";
import { DescriptorServer } from "@matter/main/behaviors/descriptor";
import { DeviceEnergyManagementServer } from "@matter/main/behaviors/device-energy-management";
import { IdentifyServer } from "@matter/main/behaviors/identify";
import { PowerSourceServer } from "@matter/main/behaviors/power-source";
import { TemperatureMeasurementServer } from "@matter/main/behaviors/temperature-measurement";
import { ThermostatServer } from "@matter/main/behaviors/thermostat";
import { UserLabelServer } from "@matter/main/behaviors/user-label";
import { DeviceEnergyManagement } from "@matter/main/clusters/device-energy-management";
import { PowerSource } from "@matter/main/clusters/power-source";
import { Thermostat } from "@matter/main/clusters/thermostat";
import { HeatPumpDevice } from "@matter/main/devices/heat-pump";
import { TemperatureSensorDevice } from "@matter/main/devices/temperature-sensor";
import { ThermostatDevice } from "@matter/main/devices/thermostat";
import { DeviceEnergyManagementEndpoint } from "@matter/main/endpoints/device-energy-management";
import { ElectricalSensorEndpoint } from "@matter/main/endpoints/electrical-sensor";
import { PowerSourceEndpoint } from "@matter/main/endpoints/power-source";
import { StatusResponse } from "@matter/main/types";
import {
    DEFAULT_DEM_MODE,
    DEM_MODES,
    demModePermissions,
    demModeServer,
    energyMeasurementState,
    EnergyMeasurementServer,
    NodePowerTopologyServer,
    PowerMeasurementServer,
    powerMeasurementState,
    updateMeasurements,
} from "../shared/energy.js";
import {
    ADJUST_MAX_DURATION_S,
    ADJUST_MIN_DURATION_S,
    ADJUST_MIN_W,
    AdjustmentEndCause,
    HeatPump,
    MAX_ELECTRICAL_W,
} from "../sim/heatpump.js";

const toMatterTemp = (celsius: number) => Math.round(celsius * 100);

const { AdjustmentCause, Cause, EsaState, OptOutState, PowerAdjustReason } = DeviceEnergyManagement;

const TaggedDescriptorServer = DescriptorServer.with("TagList");

/** The Heat Pump device type requires the DEM to support Power Adjustment; it also reports a 24 h power forecast. */
const HeatPumpDemBase = DeviceEnergyManagementServer.with("PowerAdjustment", "PowerForecastReporting");

/** Maps the optimisation sources the user permits to the DEM OptOutState. */
function optOutState({ local, grid }: { local: boolean; grid: boolean }) {
    if (local && grid) return OptOutState.NoOptOut;
    if (local) return OptOutState.GridOptOut;
    if (grid) return OptOutState.LocalOptOut;
    return OptOutState.OptOut;
}

/** DEM state reflecting the simulator's current power adjustment. */
function demState(heatPump: HeatPump) {
    const adjustment = heatPump.adjustment;
    return {
        esaState: adjustment ? EsaState.PowerAdjustActive : EsaState.Online,
        optOutState: optOutState(heatPump.optimisation),
        powerAdjustmentCapability: {
            powerAdjustCapability: [
                {
                    minPower: ADJUST_MIN_W * 1000,
                    maxPower: MAX_ELECTRICAL_W * 1000,
                    minDuration: ADJUST_MIN_DURATION_S,
                    maxDuration: ADJUST_MAX_DURATION_S,
                },
            ],
            cause: !adjustment
                ? PowerAdjustReason.NoAdjustment
                : adjustment.cause === "local"
                  ? PowerAdjustReason.LocalOptimizationAdjustment
                  : PowerAdjustReason.GridOptimizationAdjustment,
        },
    };
}

const END_CAUSES: Record<AdjustmentEndCause, DeviceEnergyManagement.Cause> = {
    completed: Cause.NormalCompletion,
    cancelled: Cause.Cancelled,
    "opt-out": Cause.UserOptOut,
};

/**
 * Endpoint 1 is the heat pump, composed of:
 * - endpoint 2: Device Energy Management + Electrical Sensor at the grid connection
 * - endpoint 3: Thermostat for the heated space
 * - endpoint 4: outdoor Temperature Sensor
 * - endpoint 5: grid Power Source
 *
 * The tree is built whole and added once, so device type conformance is judged on the complete composition.
 */
export async function addEndpoints(node: ServerNode, heatPump: HeatPump) {
    class HeatPumpDemServer extends HeatPumpDemBase {
        override powerAdjustRequest({ power, duration, cause }: DeviceEnergyManagement.PowerAdjustRequest) {
            const watts = Number(power) / 1000;
            if (watts < ADJUST_MIN_W || watts > MAX_ELECTRICAL_W) {
                throw new StatusResponse.ConstraintErrorError(`Power must be between ${ADJUST_MIN_W} and ${MAX_ELECTRICAL_W} W`);
            }
            if (duration < ADJUST_MIN_DURATION_S || duration > ADJUST_MAX_DURATION_S) {
                throw new StatusResponse.ConstraintErrorError(
                    `Duration must be between ${ADJUST_MIN_DURATION_S} and ${ADJUST_MAX_DURATION_S} s`,
                );
            }
            const source = cause === AdjustmentCause.LocalOptimization ? "local" : "grid";
            if (!heatPump.optimisation[source]) {
                throw new StatusResponse.ConstraintErrorError(`User has opted out of ${source} optimisation`);
            }
            heatPump.startAdjustment(watts, duration, source);
        }

        override cancelPowerAdjustRequest() {
            if (!heatPump.adjustment) {
                throw new StatusResponse.InvalidInStateError("No power adjustment is active");
            }
            heatPump.endAdjustment("cancelled");
        }
    }

    class HeatPumpThermostatServer extends ThermostatServer.with("Heating") {
        override async initialize() {
            await super.initialize();
            // Setpoint and mode can be written by controllers or changed with SetpointRaiseLower; feed them back.
            this.reactTo(this.events.occupiedHeatingSetpoint$Changed, setpoint => {
                heatPump.setSetpoint(setpoint / 100);
            });
            this.reactTo(this.events.systemMode$Changed, mode => {
                heatPump.setMode(mode === Thermostat.SystemMode.Off ? "off" : "heat");
            });
        }
    }

    const { setpointC, outdoorC, mode } = heatPump.settings.value;

    const energy = new Endpoint(
        DeviceEnergyManagementEndpoint.with(
            DescriptorServer,
            HeatPumpDemServer,
            demModeServer(mode => heatPump.setOptimisation(demModePermissions(mode))),
            PowerMeasurementServer,
            EnergyMeasurementServer,
            NodePowerTopologyServer,
        ),
        {
            id: "energy",
            number: 2,
            descriptor: {
                deviceTypeList: [
                    { deviceType: DeviceEnergyManagementEndpoint.deviceType, revision: DeviceEnergyManagementEndpoint.deviceRevision },
                    { deviceType: ElectricalSensorEndpoint.deviceType, revision: ElectricalSensorEndpoint.deviceRevision },
                ],
            },
            deviceEnergyManagement: {
                esaType: DeviceEnergyManagement.EsaType.SpaceHeating,
                esaCanGenerate: false,
                absMinPower: 0,
                absMaxPower: MAX_ELECTRICAL_W * 1000,
                forecast: heatPump.forecast,
                ...demState(heatPump),
            },
            deviceEnergyManagementMode: { supportedModes: DEM_MODES, currentMode: DEFAULT_DEM_MODE },
            electricalPowerMeasurement: powerMeasurementState(0, MAX_ELECTRICAL_W),
            electricalEnergyMeasurement: energyMeasurementState(),
            powerTopology: {},
        },
    );

    const thermostat = new Endpoint(ThermostatDevice.with(TaggedDescriptorServer, HeatPumpThermostatServer, IdentifyServer, UserLabelServer), {
        id: "thermostat",
        number: 3,
        descriptor: { tagList: [CommonLocationTag.Indoor] },
        userLabel: { labelList: [] },
        thermostat: {
            controlSequenceOfOperation: Thermostat.ControlSequenceOfOperation.HeatingOnly,
            systemMode: mode === "off" ? Thermostat.SystemMode.Off : Thermostat.SystemMode.Heat,
            externalMeasuredIndoorTemperature: toMatterTemp(heatPump.indoorC),
            outdoorTemperature: toMatterTemp(outdoorC),
            occupiedHeatingSetpoint: toMatterTemp(setpointC),
            absMinHeatSetpointLimit: 700,
            absMaxHeatSetpointLimit: 3000,
            minHeatSetpointLimit: 700,
            maxHeatSetpointLimit: 3000,
            piHeatingDemand: 0,
            thermostatRunningState: { heat: false, cool: false, fan: false, heatStage2: false, coolStage2: false, fanStage2: false, fanStage3: false },
        },
    });

    const outdoor = new Endpoint(TemperatureSensorDevice.with(TaggedDescriptorServer, TemperatureMeasurementServer, IdentifyServer), {
        id: "outdoor-temperature",
        number: 4,
        descriptor: { tagList: [CommonLocationTag.Outdoor] },
        temperatureMeasurement: { measuredValue: toMatterTemp(outdoorC), minMeasuredValue: -4000, maxMeasuredValue: 6000 },
    });

    const powerSource = new Endpoint(PowerSourceEndpoint.with(TaggedDescriptorServer, PowerSourceServer.with("Wired")), {
        id: "power-source",
        number: 5,
        descriptor: { tagList: [PowerSourceTag.Grid] },
        powerSource: {
            status: PowerSource.PowerSourceStatus.Active,
            order: 0,
            description: "Mains",
            wiredCurrentType: PowerSource.WiredCurrentType.Ac,
            wiredNominalVoltage: 230_000,
            endpointList: [1, 2, 3, 4, 5].map(n => EndpointNumber(n)),
        },
    });

    const heatPumpEndpoint = new Endpoint(HeatPumpDevice.with(IdentifyServer), {
        id: "heat-pump",
        number: 1,
        parts: [energy, thermostat, outdoor, powerSource],
    });
    await node.add(heatPumpEndpoint);

    return { heatPump: heatPumpEndpoint, energy, thermostat, outdoor };
}

/** Mirrors simulator changes onto the Matter endpoints. Updates are serialised and coalesced. */
export function bindEndpoints(heatPump: HeatPump, endpoints: { energy: Endpoint; thermostat: Endpoint; outdoor: Endpoint }) {
    const { energy, thermostat, outdoor } = endpoints;
    let pending = false;
    let running: Promise<void> = Promise.resolve();
    let lastPowerW = -1;
    let lastEnergyPush = 0;

    const push = async () => {
        pending = false;
        const { setpointC, outdoorC, mode } = heatPump.settings.value;
        await thermostat.set({
            thermostat: {
                externalMeasuredIndoorTemperature: toMatterTemp(heatPump.indoorC),
                outdoorTemperature: toMatterTemp(outdoorC),
                occupiedHeatingSetpoint: toMatterTemp(setpointC),
                systemMode: mode === "off" ? Thermostat.SystemMode.Off : Thermostat.SystemMode.Heat,
                piHeatingDemand: Math.round((100 * heatPump.powerW) / MAX_ELECTRICAL_W),
                thermostatRunningState: { heat: heatPump.compressorOn, cool: false, fan: false, heatStage2: false, coolStage2: false, fanStage2: false, fanStage3: false },
            },
        } as never);
        await outdoor.set({ temperatureMeasurement: { measuredValue: toMatterTemp(outdoorC) } } as never);
        await energy.set({ deviceEnergyManagement: { forecast: heatPump.forecast, ...demState(heatPump) } } as never);

        // Power is pushed when it changes noticeably; cumulative energy at most every 10 s.
        const now = Date.now();
        if (Math.abs(heatPump.powerW - lastPowerW) >= 5 || now - lastEnergyPush > 10_000) {
            lastPowerW = heatPump.powerW;
            lastEnergyPush = now;
            await updateMeasurements(energy, heatPump.powerW, heatPump.settings.value.energyWh);
        }
    };

    const enqueue = (task: () => unknown) => {
        running = running
            .then(async () => {
                await task();
            })
            .catch(error => {
                // Updates racing a factory reset are dropped; the reset publishes fresh state once the node is back.
                if (!energy.lifecycle.isReady || !thermostat.lifecycle.isReady) return;
                console.error("Failed to update Matter state", error);
            });
    };

    heatPump.on("change", () => {
        if (pending) return;
        pending = true;
        enqueue(push);
    });

    // DEM events are queued with the state updates so they are emitted in order.
    heatPump.on("adjustStart", () => {
        enqueue(() =>
            energy.act(agent => {
                agent.get(HeatPumpDemBase).events.powerAdjustStart.emit(undefined, agent.context);
            }),
        );
    });
    heatPump.on("adjustEnd", ({ cause, durationS, energyWh }: { cause: AdjustmentEndCause; durationS: number; energyWh: number }) => {
        enqueue(() =>
            energy.act(agent => {
                agent.get(HeatPumpDemBase).events.powerAdjustEnd.emit(
                    { cause: END_CAUSES[cause], duration: durationS, energyUse: Math.round(energyWh * 1000) },
                    agent.context,
                );
            }),
        );
    });
}
