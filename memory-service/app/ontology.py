"""Custom Pydantic entity ontology for the 6 family long-term memory domains.

Used as `entity_types` in Graphiti `add_episode` calls so core family entities
stay structured while open-world facts remain freely extensible.
"""

from pydantic import BaseModel, Field


class FamilyMember(BaseModel):
    """Canonical family member or pet anchored to SQLite `memory_entities`."""

    canonical_entity_id: str | None = Field(
        default=None, description="Canonical entity ID from SQLite (e.g. ent_father)"
    )
    display_label: str | None = Field(
        default=None, description="Common family nickname (e.g. 爸爸, 妈妈)"
    )
    role_in_family: str | None = Field(
        default=None, description="Role or kinship relation within the household"
    )


class HealthCondition(BaseModel):
    """Chronic condition, clinical diagnosis, or family medical history item."""

    severity: str | None = Field(default=None, description="mild | moderate | severe")
    clinical_status: str | None = Field(
        default=None, description="active | remission | resolved | family_history"
    )


class Medication(BaseModel):
    """Prescription drug, OTC medication, or supplement."""

    dosage: str | None = Field(default=None, description="e.g. 5mg, 10mg")
    frequency: str | None = Field(default=None, description="e.g. 每日一次 早餐后")
    route: str | None = Field(default=None, description="oral | topical | injection")


class Allergy(BaseModel):
    """Drug, food, or environmental allergen."""

    reaction: str | None = Field(default=None, description="Observed allergic reaction")
    severity: str | None = Field(
        default=None, description="mild | moderate | severe | anaphylaxis"
    )


class AssetOrPolicy(BaseModel):
    """Insurance policy, identity document, property, vehicle, or major household asset."""

    category: str | None = Field(
        default=None, description="insurance | document | property | vehicle | account"
    )
    masked_identifier: str | None = Field(
        default=None,
        description="Masked identifier only (e.g. last 4 digits); never store full IDs",
    )
    expiry_date: str | None = Field(default=None, description="ISO date YYYY-MM-DD")


class HomeDevice(BaseModel):
    """Household appliance or maintainable home equipment."""

    brand_model: str | None = Field(default=None, description="Brand and model number")
    room: str | None = Field(default=None, description="Room or location in home")
    warranty_until: str | None = Field(default=None, description="ISO date YYYY-MM-DD")


class OrganizationOrPlace(BaseModel):
    """Hospital, department, school, insurer, property management, or repair vendor."""

    org_type: str | None = Field(
        default=None,
        description="hospital | department | school | insurer | vendor | place",
    )


class MilestoneEvent(BaseModel):
    """Significant life, medical, vaccination, educational, or household event."""

    event_category: str | None = Field(
        default=None,
        description="medical_visit | checkup | vaccination | exam | anniversary | maintenance",
    )


ENTITY_TYPES: dict[str, type[BaseModel]] = {
    "FamilyMember": FamilyMember,
    "HealthCondition": HealthCondition,
    "Medication": Medication,
    "Allergy": Allergy,
    "AssetOrPolicy": AssetOrPolicy,
    "HomeDevice": HomeDevice,
    "OrganizationOrPlace": OrganizationOrPlace,
    "MilestoneEvent": MilestoneEvent,
}
