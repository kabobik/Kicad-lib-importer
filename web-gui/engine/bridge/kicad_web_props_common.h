/*
 * This program source code file is part of KiCad Web GUI (GPLv3+).
 *
 * Shared C++20 PROPERTY_MANAGER <-> JSON bridge for both PCB_EDIT_FRAME
 * and SCH_EDIT_FRAME. Uses KiCad's native PROPERTY_MANAGER, validators,
 * and SCH_COMMIT / BOARD_COMMIT so edits share native Undo/Redo and DRC/ERC.
 *
 * Licensed under the GNU General Public License version 3 or later.
 */

#ifndef KICAD_WEB_PROPS_COMMON_H
#define KICAD_WEB_PROPS_COMMON_H

#include <cmath>
#include <functional>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include <class_draw_panel_gal.h>
#include <commit.h>
#include <eda_draw_frame.h>
#include <eda_item.h>
#include <gal/color4d.h>
#include <gal/graphics_abstraction_layer.h>
#include <view/view.h>
#include <geometry/eda_angle.h>
#include <properties/color4d_variant.h>
#include <properties/eda_angle_variant.h>
#include <properties/property.h>
#include <properties/property_mgr.h>
#include <properties/std_optional_variants.h>
#include <tool/selection.h>

namespace kicad_web_props
{

using json = nlohmann::json;
using ChoiceList = std::vector<std::pair<std::string, std::string>>;
using ExtraChoicesFn = std::function<void( PROPERTY_BASE*, EDA_ITEM*, ChoiceList& )>;

inline std::string ToUtf8( const wxString& aStr )
{
    const wxScopedCharBuffer buf = aStr.ToUTF8();
    return buf ? std::string( buf.data(), buf.length() ) : std::string();
}

inline double Round4( double aVal )
{
    return std::round( aVal * 10000.0 ) / 10000.0;
}

struct SerializedValue
{
    bool        ok = false;
    std::string kind = "string";
    std::string unit;
    json        value;
};

inline SerializedValue ReadPropertyValue( EDA_ITEM* aItem,
                                          PROPERTY_BASE* aProp,
                                          double aIuPerMm,
                                          const ChoiceList& aChoices )
{
    SerializedValue out;
    const wxAny     any = aItem->Get( aProp );

    if( any.IsNull() )
        return out;

    if( !aChoices.empty() || aProp->HasChoices() )
    {
        int enumVal = 0;
        if( any.GetAs<int>( &enumVal ) )
        {
            out.ok = true;
            out.kind = "enum";
            out.value = std::to_string( enumVal );
            return out;
        }
    }

    if( any.CheckType<bool>() )
    {
        out.ok = true;
        out.kind = "boolean";
        out.value = wxANY_AS( any, bool );
        return out;
    }

    if( any.CheckType<wxString>() )
    {
        out.ok = true;
        const std::string name = ToUtf8( aProp->Name() );
        out.kind = ( name == "Footprint" ) ? "footprint" : "string";
        out.value = ToUtf8( wxANY_AS( any, wxString ) );
        return out;
    }

    if( any.CheckType<EDA_ANGLE>() )
    {
        out.ok = true;
        out.kind = "unit";
        out.unit = "°";
        out.value = Round4( wxANY_AS( any, EDA_ANGLE ).AsDegrees() );
        return out;
    }

    if( any.CheckType<KIGFX::COLOR4D>() )
    {
        out.ok = true;
        out.kind = "color";
        out.value = ToUtf8( wxANY_AS( any, KIGFX::COLOR4D ).ToHexString() );
        return out;
    }

    const PROPERTY_DISPLAY disp = aProp->Display();

    auto emitNumeric = [&]( double aRaw ) -> SerializedValue
    {
        SerializedValue res;
        res.ok = true;
        if( disp == PT_SIZE || disp == PT_COORD )
        {
            res.kind = "unit";
            res.unit = "mm";
            res.value = Round4( aRaw / aIuPerMm );
        }
        else if( disp == PT_DEGREE )
        {
            res.kind = "unit";
            res.unit = "°";
            res.value = Round4( aRaw );
        }
        else if( disp == PT_DECIDEGREE )
        {
            res.kind = "unit";
            res.unit = "°";
            res.value = Round4( aRaw / 10.0 );
        }
        else if( disp == PT_AREA )
        {
            res.kind = "unit";
            res.unit = "mm²";
            res.value = Round4( aRaw / ( aIuPerMm * aIuPerMm ) );
        }
        else
        {
            res.kind = "number";
            res.value = Round4( aRaw );
        }
        return res;
    };

    if( any.CheckType<int>() )
        return emitNumeric( static_cast<double>( wxANY_AS( any, int ) ) );
    if( any.CheckType<long>() )
        return emitNumeric( static_cast<double>( wxANY_AS( any, long ) ) );
    if( any.CheckType<unsigned>() )
        return emitNumeric( static_cast<double>( wxANY_AS( any, unsigned ) ) );
    if( any.CheckType<double>() )
        return emitNumeric( wxANY_AS( any, double ) );

    if( any.CheckType<std::optional<int>>() )
    {
        const auto opt = wxANY_AS( any, std::optional<int> );
        if( opt.has_value() )
            return emitNumeric( static_cast<double>( *opt ) );
        out.ok = true;
        out.kind = ( disp == PT_SIZE || disp == PT_COORD ) ? "unit" : "number";
        if( out.kind == "unit" )
            out.unit = "mm";
        out.value = "";
        return out;
    }

    if( any.CheckType<std::optional<double>>() )
    {
        const auto opt = wxANY_AS( any, std::optional<double> );
        if( opt.has_value() )
            return emitNumeric( *opt );
        out.ok = true;
        out.kind = ( disp == PT_SIZE || disp == PT_COORD ) ? "unit" : "number";
        if( out.kind == "unit" )
            out.unit = "mm";
        out.value = "";
        return out;
    }

    return out;
}

inline std::string SerializeSelectionProperties( const SELECTION& aSelection,
                                                 double aIuPerMm,
                                                 bool aIsLibraryEditor,
                                                 const std::string& aDocLabel,
                                                 UNITS_PROVIDER* aUnitsProvider = nullptr,
                                                 const ExtraChoicesFn& aExtraChoices = nullptr )
{
    if( aSelection.Empty() )
        return "";

    std::set<TYPE_ID> types;
    for( EDA_ITEM* item : aSelection )
    {
        if( item )
            types.insert( TYPE_HASH( *item ) );
    }

    if( types.empty() )
        return "";

    PROPERTY_MANAGER&                  propMgr = PROPERTY_MANAGER::Instance();
    std::map<wxString, PROPERTY_BASE*> commonProps;
    for( PROPERTY_BASE* prop : propMgr.GetProperties( *types.begin() ) )
        commonProps.emplace( prop->Name(), prop );

    std::map<wxString, int> displayOrder;
    for( const auto& entry : propMgr.GetDisplayOrder( *types.begin() ) )
        displayOrder.emplace( entry.first->Name(), entry.second );

    std::vector<wxString> groupDisplayOrder = propMgr.GetGroupDisplayOrder( *types.begin() );
    std::set<wxString>    seenGroups( groupDisplayOrder.begin(), groupDisplayOrder.end() );

    for( auto itType = std::next( types.begin() ); itType != types.end(); ++itType )
    {
        const TYPE_ID type = *itType;
        for( const wxString& group : propMgr.GetGroupDisplayOrder( type ) )
        {
            if( !seenGroups.count( group ) )
            {
                groupDisplayOrder.push_back( group );
                seenGroups.insert( group );
            }
        }
        for( auto it = commonProps.begin(); it != commonProps.end(); )
        {
            if( !propMgr.GetProperty( type, it->first ) )
                it = commonProps.erase( it );
            else
                ++it;
        }
    }

    const bool isDesignEditor = !aIsLibraryEditor;
    struct FieldEntry
    {
        int  order = 0;
        json field;
    };
    std::map<wxString, std::vector<FieldEntry>> grouped;

    for( const auto& [name, firstProp] : commonProps )
    {
        if( firstProp->IsHiddenFromPropertiesManager() )
            continue;
        if( aIsLibraryEditor && firstProp->IsHiddenFromLibraryEditors() )
            continue;
        if( isDesignEditor && firstProp->IsHiddenFromDesignEditors() )
            continue;

        bool            available = true;
        bool            writable = true;
        bool            mixed = false;
        bool            haveFirst = false;
        SerializedValue commonVal;
        ChoiceList      commonChoices;

        for( EDA_ITEM* item : aSelection )
        {
            if( !item )
                continue;

            PROPERTY_BASE* prop = propMgr.GetProperty( TYPE_HASH( *item ), name );
            if( !prop || !propMgr.IsAvailableFor( TYPE_HASH( *item ), prop, item )
                || prop->IsHiddenFromPropertiesManager() )
            {
                available = false;
                break;
            }

            ChoiceList itemChoices;
            wxPGChoices wxChoices = prop->GetChoices( item );
            if( wxChoices.GetCount() > 0 )
            {
                const wxArrayString labels = wxChoices.GetLabels();
                const wxArrayInt    vals = wxChoices.GetValuesForStrings( labels );
                for( size_t i = 0; i < labels.GetCount(); ++i )
                {
                    const int v = ( i < vals.GetCount() ) ? vals[i] : static_cast<int>( i );
                    itemChoices.emplace_back( std::to_string( v ), ToUtf8( labels[i] ) );
                }
            }
            if( itemChoices.empty() && aExtraChoices )
                aExtraChoices( prop, item, itemChoices );

            if( !propMgr.IsWriteableFor( TYPE_HASH( *item ), prop, item ) )
                writable = false;

            const SerializedValue sv = ReadPropertyValue( item, prop, aIuPerMm, itemChoices );
            if( !sv.ok )
            {
                available = false;
                break;
            }

            if( !haveFirst )
            {
                commonVal = sv;
                commonChoices = std::move( itemChoices );
                haveFirst = true;
            }
            else if( !mixed && sv.value != commonVal.value )
            {
                mixed = true;
            }
        }

        if( !available || !haveFirst )
            continue;

        const std::string fieldId = ToUtf8( name );
        const std::string label = ToUtf8( wxGetTranslation( name ) );
        json field = {
            { "id", fieldId },
            { "label", label.empty() ? fieldId : label },
            { "kind", commonVal.kind },
            { "value", mixed ? json( "" ) : commonVal.value },
            { "readonly", !writable },
        };
        if( mixed )
            field["mixed"] = true;
        if( !commonVal.unit.empty() )
            field["unit"] = commonVal.unit;
        if( !commonChoices.empty() )
        {
            json arr = json::array();
            for( const auto& [cv, cl] : commonChoices )
                arr.push_back( { { "value", cv }, { "label", cl } } );
            field["choices"] = std::move( arr );
        }

        const wxString groupKey = firstProp->Group();
        const int      ord = displayOrder.count( name ) ? displayOrder[name] : 9999;
        grouped[groupKey].push_back( FieldEntry{ ord, std::move( field ) } );
    }

    json groupsJson = json::array();
    auto emitGroup = [&]( const wxString& aGroupKey )
    {
        auto it = grouped.find( aGroupKey );
        if( it == grouped.end() || it->second.empty() )
            return;

        auto& entries = it->second;
        std::stable_sort( entries.begin(), entries.end(),
                          []( const FieldEntry& a, const FieldEntry& b ) { return a.order < b.order; } );

        json fieldsArr = json::array();
        for( auto& e : entries )
            fieldsArr.push_back( std::move( e.field ) );

        const std::string gId = aGroupKey.IsEmpty() ? "general" : ToUtf8( aGroupKey );
        const std::string gLabel = aGroupKey.IsEmpty()
            ? "General"
            : ToUtf8( wxGetTranslation( aGroupKey ) );
        groupsJson.push_back( {
            { "id", gId },
            { "label", gLabel.empty() ? gId : gLabel },
            { "fields", std::move( fieldsArr ) },
        } );
    };

    std::set<wxString> emitted;
    for( const wxString& g : groupDisplayOrder )
    {
        emitGroup( g );
        emitted.insert( g );
    }
    for( const auto& [g, _] : grouped )
    {
        if( !emitted.count( g ) )
            emitGroup( g );
    }

    EDA_ITEM*   front = aSelection.Front();
    std::string title;
    std::string subtitle;
    if( aSelection.Size() == 1 && front )
    {
        title = ToUtf8( front->GetFriendlyName() );
        if( aUnitsProvider )
            subtitle = ToUtf8( front->GetItemDescription( aUnitsProvider, false ) );
        if( subtitle == title )
            subtitle.clear();
    }
    else
    {
        const std::string kindLabel = ( types.size() == 1 && front )
            ? ToUtf8( front->GetFriendlyName() )
            : std::string( "Selection" );
        title = kindLabel + " · " + std::to_string( aSelection.Size() );
    }

    json ctx = {
        { "target", "selection" },
        { "title", title },
        { "subtitle", subtitle },
        { "alternateTargets", json::array( { { { "target", "document" }, { "label", aDocLabel } } } ) },
        { "groups", std::move( groupsJson ) },
    };

    return ctx.dump();
}

inline bool BuildVariantForProperty( EDA_ITEM* aItem,
                                     PROPERTY_BASE* aProp,
                                     const json& aVal,
                                     double aIuPerMm,
                                     bool aIsEnumOrLayer,
                                     wxVariant& aOutVariant )
{
    const wxAny cur = aItem->Get( aProp );
    const PROPERTY_DISPLAY disp = aProp->Display();

    if( aIsEnumOrLayer || aProp->HasChoices() )
    {
        long v = 0;
        if( aVal.is_number_integer() )
            v = aVal.get<long>();
        else if( aVal.is_string() )
        {
            try { v = std::stol( aVal.get<std::string>() ); }
            catch( ... ) { return false; }
        }
        else
            return false;

        aOutVariant = wxVariant( v );
        return true;
    }

    if( cur.CheckType<bool>() )
    {
        bool b = false;
        if( aVal.is_boolean() )
            b = aVal.get<bool>();
        else if( aVal.is_number() )
            b = aVal.get<double>() != 0.0;
        else if( aVal.is_string() )
            b = ( aVal.get<std::string>() == "true" || aVal.get<std::string>() == "1" );
        else
            return false;

        aOutVariant = wxVariant( b );
        return true;
    }

    if( cur.CheckType<wxString>() )
    {
        std::string s = aVal.is_string() ? aVal.get<std::string>() : aVal.dump();
        aOutVariant = wxVariant( wxString::FromUTF8( s.c_str(), s.size() ) );
        return true;
    }

    auto parseDouble = [&]( double& aOut ) -> bool
    {
        if( aVal.is_number() )
        {
            aOut = aVal.get<double>();
            return true;
        }
        if( aVal.is_string() )
        {
            std::string s = aVal.get<std::string>();
            if( s.empty() )
                return false;
            std::replace( s.begin(), s.end(), ',', '.' );
            try { aOut = std::stod( s ); return true; }
            catch( ... ) { return false; }
        }
        return false;
    };

    if( cur.CheckType<EDA_ANGLE>() )
    {
        double deg = 0.0;
        if( !parseDouble( deg ) )
            return false;
        aOutVariant = wxVariant( new EDA_ANGLE_VARIANT_DATA( EDA_ANGLE( deg, DEGREES_T ) ) );
        return true;
    }

    if( cur.CheckType<KIGFX::COLOR4D>() )
    {
        if( !aVal.is_string() )
            return false;
        KIGFX::COLOR4D c;
        if( !c.SetFromHexString( wxString::FromUTF8( aVal.get<std::string>() ) ) )
            return false;
        aOutVariant = wxVariant( new COLOR4D_VARIANT_DATA( c ) );
        return true;
    }

    auto scaleNumeric = [&]( double aNum ) -> double
    {
        if( disp == PT_SIZE || disp == PT_COORD )
            return aNum * aIuPerMm;
        if( disp == PT_DECIDEGREE )
            return aNum * 10.0;
        if( disp == PT_AREA )
            return aNum * aIuPerMm * aIuPerMm;
        return aNum;
    };

    if( cur.CheckType<int>() || cur.CheckType<long>() || cur.CheckType<unsigned>() )
    {
        double num = 0.0;
        if( !parseDouble( num ) )
            return false;
        const long scaled = static_cast<long>( std::llround( scaleNumeric( num ) ) );
        aOutVariant = wxVariant( scaled );
        return true;
    }

    if( cur.CheckType<double>() )
    {
        double num = 0.0;
        if( !parseDouble( num ) )
            return false;
        aOutVariant = wxVariant( scaleNumeric( num ) );
        return true;
    }

    if( cur.CheckType<std::optional<int>>() )
    {
        if( aVal.is_null() || ( aVal.is_string() && aVal.get<std::string>().empty() ) )
        {
            aOutVariant = wxVariant( new STD_OPTIONAL_INT_VARIANT_DATA( std::nullopt ) );
            return true;
        }
        double num = 0.0;
        if( !parseDouble( num ) )
            return false;
        const int scaled = static_cast<int>( std::llround( scaleNumeric( num ) ) );
        aOutVariant = wxVariant( new STD_OPTIONAL_INT_VARIANT_DATA( scaled ) );
        return true;
    }

    if( cur.CheckType<std::optional<double>>() )
    {
        if( aVal.is_null() || ( aVal.is_string() && aVal.get<std::string>().empty() ) )
        {
            aOutVariant = wxVariant( new STD_OPTIONAL_DOUBLE_VARIANT_DATA( std::nullopt ) );
            return true;
        }
        double num = 0.0;
        if( !parseDouble( num ) )
            return false;
        aOutVariant = wxVariant( new STD_OPTIONAL_DOUBLE_VARIANT_DATA( scaleNumeric( num ) ) );
        return true;
    }

    return false;
}

inline std::string SerializeGridState( EDA_DRAW_FRAME* aFrame, double aIuPerMm )
{
    bool   visible = true;
    double stepMm = 0.5;

    if( aFrame )
    {
        visible = aFrame->IsGridVisible();
        if( auto* canvas = aFrame->GetCanvas() )
        {
            if( auto* gal = canvas->GetGAL() )
            {
                const VECTOR2D sz = gal->GetGridSize();
                if( sz.x > 0.0 )
                    stepMm = Round4( sz.x / aIuPerMm );
            }
        }
    }

    return json{ { "visible", visible }, { "stepMm", stepMm } }.dump();
}

inline void ApplyGridState( EDA_DRAW_FRAME* aFrame, bool aVisible, double aStepMm, double aIuPerMm )
{
    if( !aFrame )
        return;

    aFrame->SetGridVisibility( aVisible );

    if( auto* canvas = aFrame->GetCanvas() )
    {
        if( aStepMm > 0.0 )
        {
            if( auto* gal = canvas->GetGAL() )
            {
                const double iu = aStepMm * aIuPerMm;
                gal->SetGridSize( VECTOR2D( iu, iu ) );
            }
        }
        if( auto* view = canvas->GetView() )
            view->MarkTargetDirty( KIGFX::TARGET_NONCACHED );
        canvas->Refresh();
    }
}

} // namespace kicad_web_props

#endif // KICAD_WEB_PROPS_COMMON_H
